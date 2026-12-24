#!/usr/bin/env bun
/**
 * SecunitManifest.ts — builds the release manifest, and keeps the history of what past releases shipped.
 *
 *   bun PAI/TOOLS/SecunitManifest.ts history <clone>   rebuild release-history.json from a clone's tags
 *
 * release.ts calls the functions below. release-history.json stays in the private tree; each release
 * carries it inside its manifest.
 */
import { spawnSync } from 'child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { addRelease, canonical, classify, emptyHistory, hashFile, isInstalled, MANIFEST_NAME, parseManifest, sha256, type History, type Manifest } from './lib/secunit-update/manifest'

export const HISTORY_FILE = join(import.meta.dir, 'release-history.json')

function git(args: string[], env: Record<string, string> = {}): Buffer {
  const r = spawnSync('git', args, { stdio: 'pipe', maxBuffer: 1 << 30, env: { ...process.env, ...env } })
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr}`)
  return r.stdout
}

/** Files a push of this folder would contain. Ignored files are staged but never published. */
export function publishedFiles(stage: string): string[] {
  const gitDir = mkdtempSync(join(tmpdir(), 'secunit-ls-'))
  try {
    git(['init', '-q', gitDir])
    return git(['--work-tree', stage, 'ls-files', '-z', '--others', '--exclude-standard'], { GIT_DIR: join(gitDir, '.git'), GIT_WORK_TREE: stage })
      .toString().split('\0').filter(Boolean).sort()
  } finally { rmSync(gitDir, { recursive: true, force: true }) }
}

export function buildManifest(stage: string, version: string, history: History): Manifest {
  const files: Manifest['files'] = {}
  for (const path of publishedFiles(stage)) if (isInstalled(path)) files[path] = { sha256: hashFile(join(stage, path)), class: classify(path) }
  return { format: 1, version, files, history }
}

/** Problems with a staged manifest; empty means it describes the stage and covers every published release. */
export function manifestProblems(stage: string, version: string, lastPublished: string): string[] {
  let m: Manifest
  try { m = parseManifest(readFileSync(join(stage, MANIFEST_NAME), 'utf-8')) } catch (e) { return [`${MANIFEST_NAME}: ${(e as Error).message}`] }
  const problems: string[] = []
  if (m.version !== version) problems.push(`manifest says ${m.version}, release is ${version}`)
  if (!m.history.versions.includes(lastPublished)) problems.push(`history lacks ${lastPublished}, the last published release; run SecunitManifest.ts history <clone>`)
  const want = buildManifest(stage, version, m.history).files
  for (const p of new Set([...Object.keys(want), ...Object.keys(m.files)])) {
    if (canonical(want[p]) !== canonical(m.files[p])) problems.push(`${p}: ${!m.files[p] ? 'not in the manifest' : !want[p] ? 'listed but not staged' : 'hash or class differs'}`)
  }
  return problems
}

export function loadHistory(): History {
  if (!existsSync(HISTORY_FILE)) throw new Error(`${HISTORY_FILE} is missing; run SecunitManifest.ts history <clone>`)
  return JSON.parse(readFileSync(HISTORY_FILE, 'utf-8')) as History
}

/** After a push: the release just published becomes part of the history. */
export function recordRelease(stage: string): void {
  const m = parseManifest(readFileSync(join(stage, MANIFEST_NAME), 'utf-8'))
  const history = loadHistory()
  addRelease(history, m.version, Object.fromEntries(Object.entries(m.files).map(([p, f]) => [p, f.sha256])), JSON.parse(readFileSync(join(stage, 'settings.json'), 'utf-8')))
  writeFileSync(HISTORY_FILE, JSON.stringify(history) + '\n')
}

export function historyFromTags(clone: string): History {
  const history = emptyHistory()
  const tags = git(['-C', clone, 'tag', '--list', 'v*', '--sort=version:refname']).toString().trim().split('\n').filter(Boolean)
  if (tags.length === 0) throw new Error(`no release tags in ${clone}`)
  for (const tag of tags) {
    const files: Record<string, string> = {}
    for (const line of git(['-C', clone, 'ls-tree', '-r', '-z', tag]).toString().split('\0').filter(Boolean)) {
      const [meta, path] = line.split('\t')
      if (isInstalled(path)) files[path] = sha256(git(['-C', clone, 'cat-file', 'blob', meta.split(' ')[2]]))
    }
    addRelease(history, tag.slice(1), files, JSON.parse(git(['-C', clone, 'show', `${tag}:settings.json`]).toString()))
  }
  return history
}

if (import.meta.main) {
  const [cmd, clone] = process.argv.slice(2)
  if (cmd !== 'history' || !clone) { console.error('Usage: bun SecunitManifest.ts history <clone>'); process.exit(2) }
  const history = historyFromTags(clone)
  writeFileSync(HISTORY_FILE, JSON.stringify(history) + '\n')
  console.log(`${HISTORY_FILE}: ${history.versions.join(', ')}; ${Object.keys(history.files).length} paths`)
}
