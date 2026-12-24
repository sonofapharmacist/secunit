/**
 * apply.ts — carries out an update so that it can be undone, and so that dying halfway is harmless.
 *
 * Order: check everything, copy what will change into a backup, stage the new files on the same disk,
 * then swap them in one rename at a time. A journal in the backup folder says what was touched. If a run
 * dies during the swap, the next one rolls it back first and starts over. settings.json, which holds the
 * version, is written after the files and dependencies are in place.
 */
import { spawnSync } from 'child_process'
import { chmodSync, closeSync, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeSync } from 'fs'
import { dirname, join } from 'path'
import { canonical, hashFile, MANIFEST_NAME, parseManifest, sha256, type Manifest } from './manifest'
import { plan, type Step } from './planner'
import { mergeSettings, registeredScripts, type MergeResult } from './settings-merge'

type Json = Record<string, unknown>

/** Folders whose dependencies the harness needs. Everything else installs its own on demand. */
export const PACKAGE_DIRS = ['PAI/TOOLS', 'hooks']

interface Installed { version: string; files: Record<string, string>; deps: Record<string, string>; template: Json }
interface JournalFile { path: string; action: 'add' | 'replace' | 'remove'; hash: string | null }
interface Journal {
  /** 'applying' and 'restoring' both mean a run died partway: the next run finishes the undo. */
  status: 'staged' | 'applying' | 'restoring' | 'complete' | 'rolled-back'
  from: string | null
  to: string
  files: JournalFile[]
  settings: { existed: boolean; hash: string } | null
  recordExisted: boolean
}

export interface Options {
  source: string
  root: string
  /** Installs dependencies in a folder; throws on failure */
  installDeps: (dir: string) => void
  log: (line: string) => void
  /** Called before every change to the disk. Tests use it to stop the run at an exact point. */
  onStep?: (name: string) => void
}

export interface Prepared {
  manifest: Manifest
  template: Json
  steps: Step[]
  merge: MergeResult
  settingsChanged: boolean
  from: string | null
  record: Installed | null
  depsNeeded: string[]
  interrupted: string | null
  /** settings.json is a symlink and the merge would change it. Never written through: saved to mergedSettingsFile instead. */
  settingsHeld: boolean
}

const stateDir = (root: string) => join(root, '.secunit')
const backupsDir = (root: string) => join(stateDir(root), 'backups')
const recordFile = (root: string) => join(stateDir(root), 'installed.json')
const settingsFile = (root: string) => join(root, 'settings.json')
/** Where the merged settings go when settings.json is a symlink, for the user to copy to its target. */
export const mergedSettingsFile = (root: string) => join(stateDir(root), 'settings.merged.json')
const unfinished = (j: Journal) => j.status === 'applying' || j.status === 'restoring'

function readJson<T>(file: string, label: string): T {
  let text: string
  try { text = readFileSync(file, 'utf-8') } catch (e) { throw new Error(`can't read ${label}: ${(e as Error).message}`) }
  try { return JSON.parse(text) as T } catch (e) { throw new Error(`${label} is not valid JSON (${(e as Error).message}). Fix it, then run this again. Nothing was changed.`) }
}

/** Write to a temporary name, flush, rename: a reader sees the old file or the new one, never half of one. */
function writeAtomic(file: string, text: string, mode?: number) {
  const tmp = `${file}.secunit-tmp`
  const fd = openSync(tmp, 'w', mode ?? 0o644)
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  if (mode !== undefined) chmodSync(tmp, mode)
  renameSync(tmp, file)
}

/** Copies a file, or a symlink as a symlink. */
function copyInto(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true })
  if (lstatSync(from).isSymbolicLink()) { rmSync(to, { force: true }); symlinkSync(readlinkSync(from), to); return }
  copyFileSync(from, to)
  chmodSync(to, statSync(from).mode & 0o777)
}

const lstat = (file: string) => { try { return lstatSync(file) } catch { return null } }

/** What git would store for this path: a file's content, or a symlink's target. Null when there's nothing. */
function fingerprint(file: string): string | null {
  const st = lstat(file)
  if (!st) return null
  return st.isSymbolicLink() ? sha256(readlinkSync(file)) : st.isFile() ? hashFile(file) : 'not a file'
}

/** The first symlink on the way from the root to a path, relative to the root. */
function symlinkOn(root: string, path: string): string | null {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join('/')
    const st = lstat(join(root, rel))
    if (!st) return null
    if (st.isSymbolicLink()) return rel
  }
  return null
}

function depsHash(root: string, dir: string): string {
  return sha256(['package.json', 'bun.lock'].map((f) => (existsSync(join(root, dir, f)) ? hashFile(join(root, dir, f)) : '-')).join())
}

function journals(root: string): Array<{ dir: string; journal: Journal }> {
  if (!existsSync(backupsDir(root))) return []
  return readdirSync(backupsDir(root)).sort().flatMap((name) => {
    const dir = join(backupsDir(root), name)
    if (!existsSync(join(dir, 'journal.json'))) return []
    return [{ dir, journal: readJson<Journal>(join(dir, 'journal.json'), `the journal in ${dir}`) }]
  })
}

/** Works out the whole update without writing anything. */
export function prepare(opts: Options): Prepared {
  const { source, root } = opts
  let manifest: Manifest
  try { manifest = parseManifest(readFileSync(join(source, MANIFEST_NAME), 'utf-8')) }
  catch (e) { throw new Error(`${MANIFEST_NAME} in ${source}: ${(e as Error).message}`) }
  const damaged = Object.entries(manifest.files).filter(([p, f]) => !existsSync(join(source, p)) || hashFile(join(source, p)) !== f.sha256).map(([p]) => p)
  if (damaged.length > 0) {
    throw new Error(`${damaged.length} file(s) in ${source} don't match this release, such as ${damaged.slice(0, 3).join(', ')}. Run "git status" there, or clone it again. Nothing was changed.`)
  }

  const template = readJson<Json>(join(source, 'settings.json'), "the release's settings.json")
  const user = existsSync(settingsFile(root)) ? readJson<Json>(settingsFile(root), settingsFile(root)) : {}
  if (typeof user !== 'object' || user === null || Array.isArray(user)) throw new Error(`${settingsFile(root)} is not a JSON object. Nothing was changed.`)
  const record = existsSync(recordFile(root)) ? readJson<Installed>(recordFile(root), recordFile(root)) : null
  const merge = mergeSettings(user, template, manifest.history.settings, record?.template ?? null)

  const steps = plan({
    manifest,
    record: record?.files ?? null,
    installed: (p) => fingerprint(join(root, p)),
    symlinkOn: (p) => {
      const link = symlinkOn(root, p)
      // Old releases shipped a few symlinks. An unedited one is ours, and replacing the link itself is safe.
      const ours = link === p && Object.hasOwn(manifest.history.files, p) && manifest.history.files[p].includes(fingerprint(join(root, p)) ?? '')
      return ours ? null : link
    },
    userZoneExists: (p) => existsSync(join(root, p.split('/').slice(0, 2).join('/'))),
    registered: registeredScripts(merge.settings),
  })
  const touched = new Set(steps.filter((s) => s.action === 'add' || s.action === 'replace' || s.action === 'remove').map((s) => s.path))
  const depsNeeded = PACKAGE_DIRS.filter((dir) => {
    if (!Object.hasOwn(manifest.files, `${dir}/package.json`) || symlinkOn(root, dir)) return false
    return !existsSync(join(root, dir, 'node_modules')) || ['package.json', 'bun.lock'].some((f) => touched.has(`${dir}/${f}`)) || record?.deps[dir] !== depsHash(root, dir)
  })
  const pai = user.pai as { version?: string } | undefined
  const changed = canonical(user) !== canonical(merge.settings)
  const linked = lstat(settingsFile(root))?.isSymbolicLink() ?? false
  return {
    manifest, template, steps, merge, record, depsNeeded,
    settingsChanged: changed && !linked,
    settingsHeld: changed && linked,
    from: record?.version ?? pai?.version ?? null,
    interrupted: journals(root).find((j) => unfinished(j.journal))?.dir ?? null,
  }
}

/**
 * A killed run leaves its lock behind. Its process ID may since belong to another program, or to a zombie,
 * so existing isn't enough: the process must be an update. If we can't tell, assume it is.
 */
function isUpdateRunning(pid: number): boolean {
  if (!(pid > 0)) return true
  if (pid === process.pid) return false
  const ps = (field: string) => spawnSync('ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf-8', stdio: 'pipe' })
  // Two questions, not one regex over the joined command line: paths may contain spaces, and a shell
  // whose command merely mentions the script isn't an update. comm is the program alone (a full path on macOS).
  const comm = ps('comm'), args = ps('args')
  if ([comm, args].some((r) => r.error || (r.status !== 0 && r.stderr))) return true
  return /(^|\/)bun(\.exe)?$/.test(comm.stdout.trim()) && /SecunitUpdate\.ts(\s|$)/.test(args.stdout)
}

export function withLock<T>(root: string, run: () => T): T {
  mkdirSync(stateDir(root), { recursive: true })
  const lock = join(stateDir(root), 'lock')
  const busy = (pid: number) => new Error(`another secunit update is running (process ${pid || 'unknown'}). If that's wrong, delete ${lock}.`)
  const exists = (e: unknown) => (e as NodeJS.ErrnoException).code === 'EEXIST'
  const take = () => { const fd = openSync(lock, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd) }
  const holder = () => { try { return Number(readFileSync(lock, 'utf-8')) } catch { return null } }
  try { take() } catch (e) {
    if (!exists(e)) throw e
    const pid = holder() ?? 0
    if (isUpdateRunning(pid)) throw busy(pid)
    // Only one run may take over a dead lock. Without this, two runs that both saw it dead could each
    // replace it, the second removing the lock the first had just taken.
    const takeover = `${lock}.takeover`
    try { closeSync(openSync(takeover, 'wx')) } catch (e2) {
      if (exists(e2)) throw new Error(`another secunit update is starting. If that's wrong, delete ${takeover}.`)
      throw e2
    }
    try {
      const now = holder()
      if (now !== null && now !== pid && isUpdateRunning(now)) throw busy(now)
      rmSync(lock, { force: true })
      try { take() } catch (e3) { if (exists(e3)) throw busy(holder() ?? 0); throw e3 }
    } finally { rmSync(takeover, { force: true }) }
  }
  try { return run() } finally { rmSync(lock, { force: true }) }
}

const saveJournal = (dir: string, journal: Journal) => writeAtomic(join(dir, 'journal.json'), JSON.stringify(journal, null, 1))

/** Hook entry points go last: until then every one of them still finds the modules it was written for. */
const swapOrder = (path: string) => (/^(PAI\/)?hooks\/[^/]+$/.test(path) ? 2 : path.startsWith('hooks/') ? 1 : 0)

/** Applies a prepared update. Call inside withLock. Returns the backup folder, or null if nothing changed. */
export function apply(opts: Options, p: Prepared): string | null {
  const { source, root, log } = opts
  const step = opts.onStep ?? (() => {})
  const files: JournalFile[] = p.steps
    .filter((s): s is Step & { action: JournalFile['action'] } => s.action === 'add' || s.action === 'replace' || s.action === 'remove')
    .map((s) => ({ path: s.path, action: s.action, hash: s.action === 'remove' ? null : p.manifest.files[s.path].sha256 }))
    .sort((a, b) => Number(a.action === 'remove') - Number(b.action === 'remove') || swapOrder(a.path) - swapOrder(b.path) || Number(b.action === 'add') - Number(a.action === 'add'))
  const record = (): Installed => ({
    version: p.manifest.version,
    files: Object.fromEntries(Object.entries(p.manifest.files).map(([path, f]) => [path, f.sha256])),
    deps: Object.fromEntries(PACKAGE_DIRS.map((d) => [d, depsHash(root, d)])),
    template: p.template,
  })
  if (p.settingsHeld) { step('settings aside'); mkdirSync(stateDir(root), { recursive: true }); writeAtomic(mergedSettingsFile(root), JSON.stringify(p.merge.settings, null, 2) + '\n', 0o600) }
  if (files.length === 0 && !p.settingsChanged && p.depsNeeded.length === 0) {
    if (canonical(p.record) !== canonical(record())) { step('record'); writeAtomic(recordFile(root), JSON.stringify(record())) }
    return null
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = join(backupsDir(root), `${stamp}_${p.from ?? 'none'}-to-${p.manifest.version}`)
  const stage = join(dir, 'stage')
  const merged = JSON.stringify(p.merge.settings, null, 2) + '\n'
  const hadSettings = existsSync(settingsFile(root))
  const journal: Journal = {
    status: 'staged', from: p.from, to: p.manifest.version, files,
    settings: p.settingsChanged ? { existed: hadSettings, hash: sha256(merged) } : null,
    recordExisted: existsSync(recordFile(root)),
  }

  // Nothing live changes in this block, so a failure here (a full disk, say) only needs its own folder removed.
  try {
    step('backup')
    mkdirSync(dir, { recursive: true })
    for (const f of files) if (f.action !== 'add') copyInto(join(root, f.path), join(dir, 'files', f.path))
    if (journal.settings && hadSettings) copyInto(settingsFile(root), join(dir, 'settings.json'))
    if (journal.recordExisted) copyInto(recordFile(root), join(dir, 'installed.json'))
    for (const s of p.steps) if (s.action === 'conflict') copyInto(join(source, s.path), join(dir, 'new', s.path))
    step('stage')
    for (const f of files) if (f.action !== 'remove') copyInto(join(source, f.path), join(stage, f.path))
    saveJournal(dir, journal)
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })
    throw new Error(`couldn't prepare the update: ${(e as Error).message}. Nothing was changed.`)
  }

  try {
    step('journal')
    journal.status = 'applying'
    saveJournal(dir, journal)
    for (const f of files) {
      step(`${f.action} ${f.path}`)
      const live = join(root, f.path)
      if (f.action === 'remove') { unlinkSync(live); pruneEmpty(root, dirname(f.path)); continue }
      mkdirSync(dirname(live), { recursive: true })
      renameSync(join(stage, f.path), live)
    }
    for (const d of p.depsNeeded) { step(`deps ${d}`); log(`Installing dependencies in ${d}/ ...`); opts.installDeps(join(root, d)) }
    if (p.settingsChanged) { step('settings'); writeAtomic(settingsFile(root), merged, hadSettings ? statSync(settingsFile(root)).mode & 0o777 : 0o600) }
    step('record')
    writeAtomic(recordFile(root), JSON.stringify(record()))
    step('finish')
    journal.status = 'complete'
    saveJournal(dir, journal)
    rmSync(stage, { recursive: true, force: true })
  } catch (e) {
    log(`Update failed: ${(e as Error).message}`)
    log('Putting the previous version back ...')
    restore(opts, dir, journal)
    throw new Error('the update failed and the previous version was restored.')
  }
  return dir
}

function pruneEmpty(root: string, rel: string) {
  while (rel !== '.' && rel !== '') {
    try { rmdirSync(join(root, rel)) } catch { return }
    rel = dirname(rel)
  }
}

/** Undoes one journal. Anything changed since the update is copied to `after/` before it's overwritten. */
function restore(opts: Options, dir: string, journal: Journal): void {
  const { root } = opts
  const step = opts.onStep ?? (() => {})
  // Marked before anything changes: a run killed partway through an undo leaves a journal the next run finishes.
  journal.status = 'restoring'
  saveJournal(dir, journal)
  // From the journal, not from what this pass changed: a re-run after a killed undo finds package.json
  // already put back and skips it, but node_modules may still be the newer version's.
  const depsTouched = journal.files.some((f) => PACKAGE_DIRS.some((d) => f.path === `${d}/package.json` || f.path === `${d}/bun.lock`))
  for (const f of [...journal.files].reverse()) {
    const live = join(root, f.path)
    const link = symlinkOn(root, f.path)
    if (link) { opts.log(`Skipped ${f.path}: ${link} is a symlink now.`); continue }
    const now = fingerprint(live)
    const old = f.action === 'add' ? null : fingerprint(join(dir, 'files', f.path))
    rmSync(`${live}.secunit-tmp`, { force: true })
    if (now === old) continue
    step(`undo ${f.path}`)
    if (now !== null && now !== f.hash) copyInto(live, join(dir, 'after', f.path))
    if (old === null) { unlinkSync(live); pruneEmpty(root, dirname(f.path)) }
    else { copyInto(join(dir, 'files', f.path), `${live}.secunit-tmp`); renameSync(`${live}.secunit-tmp`, live) }
  }
  if (journal.settings) {
    const live = settingsFile(root)
    const now = existsSync(live) ? hashFile(live) : null
    step('undo settings')
    if (now !== null && now !== journal.settings.hash && !(journal.settings.existed && now === hashFile(join(dir, 'settings.json')))) copyInto(live, join(dir, 'after', 'settings.json'))
    if (journal.settings.existed) { copyInto(join(dir, 'settings.json'), `${live}.secunit-tmp`); renameSync(`${live}.secunit-tmp`, live) }
    else rmSync(live, { force: true })
  }
  if (journal.recordExisted) { copyInto(join(dir, 'installed.json'), `${recordFile(root)}.secunit-tmp`); renameSync(`${recordFile(root)}.secunit-tmp`, recordFile(root)) }
  else rmSync(recordFile(root), { force: true })
  if (depsTouched) {
    for (const d of PACKAGE_DIRS) {
      if (!existsSync(join(root, d, 'package.json'))) continue
      try { opts.installDeps(join(root, d)) } catch (e) { opts.log(`⚠ Dependencies in ${d}/ need a manual "bun install": ${(e as Error).message}`) }
    }
  }
  journal.status = 'rolled-back'
  saveJournal(dir, journal)
  rmSync(join(dir, 'stage'), { recursive: true, force: true })
}

/** Rolls back a run that died during its swap or its undo. Call inside withLock, before prepare. Returns what it undid, newest first. */
export function recoverInterrupted(opts: Options): Array<{ dir: string; journal: Journal }> {
  // A run that died before its swap changed nothing, so its half-made backup is only clutter.
  if (existsSync(backupsDir(opts.root))) {
    for (const name of readdirSync(backupsDir(opts.root))) {
      const dir = join(backupsDir(opts.root), name)
      if (!existsSync(join(dir, 'journal.json')) || readJson<Journal>(join(dir, 'journal.json'), dir).status === 'staged') rmSync(dir, { recursive: true, force: true })
    }
  }
  const dead = journals(opts.root).filter((j) => unfinished(j.journal)).reverse()
  for (const { dir, journal } of dead) restore(opts, dir, journal)
  return dead
}

/** Undoes the most recent completed update. Call inside withLock. */
export function rollback(opts: Options): { from: string; to: string | null; dir: string; interrupted: boolean } {
  // An update that died partway is the one to undo. Undoing the completed one before it too would revert two.
  const recovered = recoverInterrupted(opts)
  if (recovered.length > 0) return { from: recovered[0].journal.to, to: recovered.at(-1)!.journal.from, dir: recovered[0].dir, interrupted: true }
  const last = journals(opts.root).filter((j) => j.journal.status === 'complete').at(-1)
  if (!last) throw new Error('there is no update to undo.')
  restore(opts, last.dir, last.journal)
  return { from: last.journal.to, to: last.journal.from, dir: last.dir, interrupted: false }
}
