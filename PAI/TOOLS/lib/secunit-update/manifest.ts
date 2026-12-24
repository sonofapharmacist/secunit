/**
 * manifest.ts — what a secunit release shipped, and what every earlier release shipped at the same paths.
 *
 * The updater compares an installed file with these hashes. A match with any release means nobody edited
 * it, so it is safe to replace, even on installs that predate the manifest. Built-ins only: this runs
 * from a fresh clone, before any dependency is installed.
 */
import { createHash } from 'crypto'
import { readFileSync } from 'fs'

export const MANIFEST_NAME = 'secunit-manifest.json'
export const HISTORY_FORMAT = 1

/**
 * code       compared with history; an edited copy is kept
 * user       the user's from the first install on; never updated
 * generated  rebuilt by tools and never hand-edited; the release copy always wins
 * runtime    written while secunit runs; a changed copy is kept without comment
 */
export type FileClass = 'code' | 'user' | 'generated' | 'runtime'

export interface History {
  format: number
  versions: string[]
  /** path → sha256 of each distinct content any listed release shipped there */
  files: Record<string, string[]>
  /** JSON pointer in settings.json → canonical JSON of each distinct value shipped there */
  settings: Record<string, string[]>
}

export interface Manifest {
  format: number
  version: string
  files: Record<string, { sha256: string; class: FileClass }>
  history: History
}

/** Repo files that describe the repo. They stay in the clone and are never installed. */
const META = /^(\.git(ignore|attributes)?|\.github\/.*|install\.sh|README\.md|CHANGELOG\.md|LICENSE|SECURITY\.md|sbom\.json|settings\.json|secunit-manifest\.json)$/
const GENERATED = /^PAI\/DOCUMENTATION\/(ARCHITECTURE_SUMMARY\.md|Decisions\/_arch-state\.json)$|(^|\/)bun\.lock$/
const RUNTIME = /\.(log|jsonl)$|^PAI\/PULSE\/Performance\/aggregator-state\.json$/

export const isInstalled = (path: string) => !META.test(path)

export function classify(path: string): FileClass {
  if (/^PAI\/(USER|MEMORY)\//.test(path)) return 'user'
  if (GENERATED.test(path)) return 'generated'
  if (RUNTIME.test(path)) return 'runtime'
  return 'code'
}

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
export const hashFile = (file: string) => sha256(readFileSync(file))

/** Throws on any path that could land outside the install root. */
export function assertSafePath(path: string): void {
  const bad = path === '' || path.startsWith('/') || /^[A-Za-z]:/.test(path) || /[\\\0]/.test(path) ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  if (bad) throw new Error(`unsafe path in manifest: ${JSON.stringify(path)}`)
}

/** JSON with sorted keys, so equal values compare equal as text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`
  }
  return JSON.stringify(value)
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isPrimitiveList = (v: unknown): v is Array<string | number | boolean | null> => Array.isArray(v) && v.every((x) => typeof x !== 'object' || x === null)
export const pointer = (parent: string, key: string) => `${parent}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`

export const emptyHistory = (): History => ({ format: HISTORY_FORMAT, versions: [], files: {}, settings: {} })

/** Objects that only make sense whole: half ours and half the user's would be a broken value. */
export const ATOMIC = new Set(['/statusLine'])

function remember(map: Record<string, string[]>, key: string, value: string) {
  const list = Object.hasOwn(map, key) ? map[key] : (map[key] = [])
  if (!list.includes(value)) list.push(value)
}

function recordSettings(map: Record<string, string[]>, value: unknown, at: string) {
  if (at === '/hooks' && isObject(value)) {
    for (const groups of Object.values(value)) {
      for (const group of groups as Array<{ hooks?: unknown[] }>) for (const hook of group.hooks ?? []) remember(map, '/hooks', canonical(hook))
    }
  } else if (isObject(value) && !ATOMIC.has(at)) {
    for (const [k, v] of Object.entries(value)) recordSettings(map, v, pointer(at, k))
  } else if (isPrimitiveList(value)) {
    for (const item of value) remember(map, at, canonical(item))
  } else {
    remember(map, at, canonical(value))
  }
}

/** Adds one release to the history. `files` holds installed paths only. */
export function addRelease(history: History, version: string, files: Record<string, string>, settings: unknown): void {
  if (!history.versions.includes(version)) history.versions.push(version)
  for (const [path, hash] of Object.entries(files)) remember(history.files, path, hash)
  recordSettings(history.settings, settings, '')
}

/**
 * On disk, paths and hashes sit in separate lists matched by position. A hash right after a path with
 * "token" or "secret" in it looks like a credential to TruffleHog, and it's smaller this way.
 */
interface Stored {
  format: number
  version: string
  versions: string[]
  settings: Record<string, string[]>
  paths: string[]
  classes: Array<FileClass | null>
  current: Array<string | null>
  past: string[][]
}

export function serializeManifest(m: Manifest): string {
  const paths = [...new Set([...Object.keys(m.files), ...Object.keys(m.history.files)])].sort()
  const stored: Stored = {
    format: m.format, version: m.version, versions: m.history.versions, settings: m.history.settings, paths,
    classes: paths.map((p) => m.files[p]?.class ?? null),
    current: paths.map((p) => m.files[p]?.sha256 ?? null),
    past: paths.map((p) => m.history.files[p] ?? []),
  }
  return JSON.stringify(stored) + '\n'
}

export function parseManifest(text: string): Manifest {
  const s = JSON.parse(text) as Stored
  const lists = [s?.paths, s?.classes, s?.current, s?.past]
  if (s?.format !== HISTORY_FORMAT || typeof s.version !== 'string' || !Array.isArray(s.versions) || !isObject(s.settings) ||
    !lists.every((l) => Array.isArray(l) && l.length === s.paths.length)) {
    throw new Error('not a secunit manifest this updater understands')
  }
  const m: Manifest = { format: s.format, version: s.version, files: {}, history: { format: s.format, versions: s.versions, files: {}, settings: s.settings } }
  s.paths.forEach((path, n) => {
    assertSafePath(path)
    const hash = s.current[n]
    if (hash !== null) m.files[path] = { sha256: hash, class: s.classes[n] ?? classify(path) }
    if (s.past[n].length > 0) m.history.files[path] = s.past[n]
  })
  return m
}
