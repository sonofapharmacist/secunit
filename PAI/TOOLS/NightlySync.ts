#!/usr/bin/env bun
/**
 * NightlySync.ts — commit ~/.claude, rebase onto Forgejo, push. Alert when it can't.
 *
 * Replaces the cron chain `git add -A && git commit && git push`, which never
 * pulled: whenever another machine had pushed first, the push was rejected,
 * logged to cron.log, and the commit sat unpushed until someone noticed
 * (48 rejections by 2026-10-06). Now the job rebases first, retries one push
 * race, and posts a P1 to Pulse /notify on any failure instead of only logging.
 * Conflicts confined to generated Knowledge MOCs (_index.md) are resolved by
 * rebuilding them; anything else still aborts and alerts.
 *
 * The broad add is deliberate (GP's call: this repo is a config backup, so
 * everything is committed) minus the paths that only change by hand review.
 * Per-machine runtime state is kept out by .gitignore, not here.
 *
 * Runs nightly on your-pai-host (cron) and by hand on the work laptop, whose SSH key needs an unlocked agent.
 * Every push from either machine, this job's or a manual one, goes through .githooks/pre-push, which
 * scans the outgoing commits for secrets. The first sync on a machine turns that hook on.
 *
 * Usage:
 *   bun NightlySync.ts --install    # only turn on the push gate and merge settings
 *   bun NightlySync.ts              # commit, rebase, push; notify on failure
 *   bun NightlySync.ts --no-notify  # same, failures go to stdout only
 *
 * Env: PAI_SYNC_ROOT (default ~/.claude), PAI_NOTIFY_URL (default Pulse /notify).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { homedir, hostname } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'

const ROOT = process.env.PAI_SYNC_ROOT ?? join(homedir(), '.claude')
const NOTIFY_URL = process.env.PAI_NOTIFY_URL ?? 'http://localhost:31337/notify'
const REMOTE = 'origin'
const BRANCH = 'main'
// Committed only after a deliberate review, never by the nightly job.
// The push gate is held with its config: an unreviewed edit here could widen or disable the scan.
// All of hooks/, not just the entry files: the security inspectors import hooks/lib/, and
// HookCanary's baseline is this repo's HEAD, so any hooks/ path this job commits is a tamper
// the canary stops reporting the next morning (proven 2026-12-24, ISA harness-verification-gaps).
// The PAI/TOOLS files are what those inspectors import from outside hooks/ (RulesInspector -> Inference.ts
// -> the rest). CLAUDE.md is canary-watched but deliberately not held: it's edited too often (ISC-20).
export const HELD = [
  '.githooks', '.gitleaks-push.toml', 'settings.json', 'hooks', 'PAI/USER/SECURITY',
  'PAI/TOOLS/Inference.ts', 'PAI/TOOLS/AgyJail.ts', 'PAI/TOOLS/lib/secrets.ts', 'PAI/TOOLS/lib/tier-inference.ts',
]
const EXCLUDE = HELD.map(p => `:!${p}`)

interface GitResult { ok: boolean; out: string }

function git(...args: string[]): GitResult {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 300_000 })
  return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

function midOperation(): string | null {
  const gitDir = join(ROOT, '.git')
  for (const [marker, what] of [['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick']]) {
    if (existsSync(join(gitDir, marker))) return what
  }
  return null
}

// Knowledge MOC dashboards, rebuilt from the notes on disk by `KnowledgeHarvester.ts index`.
// Both machines regenerate them, so they conflict whenever both harvest on the same day
// (2026-12-06). Their content is derived, so either side will do as long as we rebuild afterwards.
const GENERATED = /^PAI\/MEMORY\/KNOWLEDGE\/(?:(?:People|Companies|Ideas|Research)\/)?_index\.md$/
const MAX_AUTO_STEPS = 50

function conflictedPaths(): string[] {
  return git('diff', '--name-only', '--diff-filter=U').out.split('\n').filter(Boolean)
}

/** Rebuilds the MOCs and commits them if they changed. Returns an error string or null. */
function regenerateIndexes(): string | null {
  const r = spawnSync(process.execPath, [join(ROOT, 'PAI/TOOLS/KnowledgeHarvester.ts'), 'index'], {
    cwd: ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 300_000,
    env: { ...process.env, PAI_DIR: join(ROOT, 'PAI') },
  })
  if (r.status !== 0) return `index rebuild failed: ${`${r.stdout ?? ''}${r.stderr ?? ''}`.trim().slice(-300)}`
  const add = git('add', '--', 'PAI/MEMORY/KNOWLEDGE/_index.md', 'PAI/MEMORY/KNOWLEDGE/*/_index.md')
  if (!add.ok) return `git add of rebuilt indexes failed: ${add.out.slice(-300)}`
  if (git('diff', '--cached', '--quiet').ok) return null
  const commit = git('commit', '-q', '-m', `chore: rebuild Knowledge MOCs after sync conflict on ${hostname()}`)
  return commit.ok ? null : `commit of rebuilt indexes failed: ${commit.out.slice(-300)}`
}

/**
 * Rebases onto the remote branch. Conflicts confined to generated MOCs are resolved by
 * taking either side and rebuilding afterwards; any other conflict aborts and returns
 * the conflicted paths.
 */
function rebaseOntoRemote(): { ok: true } | { ok: false; reason: string } {
  const fetch = git('fetch', REMOTE, BRANCH)
  if (!fetch.ok) return { ok: false, reason: `fetch failed: ${fetch.out.slice(-300)}` }
  let step = git('rebase', '--autostash', `${REMOTE}/${BRANCH}`)
  let autoResolved = false

  for (let i = 0; !step.ok && i < MAX_AUTO_STEPS; i++) {
    const conflicted = conflictedPaths()
    if (!conflicted.length || !conflicted.every(p => GENERATED.test(p))) break
    const take = git('checkout', '--ours', '--', ...conflicted)
    const add = take.ok && git('add', '--', ...conflicted)
    if (!take.ok || !add || !add.ok) break
    autoResolved = true
    // If taking upstream's copy empties the commit, there's nothing left to replay: skip it.
    step = git('diff', '--cached', '--quiet').ok
      ? git('rebase', '--skip')
      : git('-c', 'core.editor=true', 'rebase', '--continue')
  }

  if (!step.ok) {
    const conflicted = conflictedPaths()
    const abort = git('rebase', '--abort')
    const files = conflicted.length ? conflicted.slice(0, 8).join(', ') : step.out.slice(-300)
    return { ok: false, reason: `rebase conflict${abort.ok ? '' : ' (abort FAILED, repo mid-rebase)'}: ${files}` }
  }
  if (autoResolved) {
    console.log('auto-resolved generated Knowledge index conflicts; rebuilding')
    const err = regenerateIndexes()
    if (err) return { ok: false, reason: err }
  }
  return { ok: true }
}

const HOOKS_DIR = '.githooks'

/** Per-clone git settings: the push gate, and the merge driver named in .gitattributes. */
function install(): string | null {
  for (const [k, v] of [
    ['core.hooksPath', HOOKS_DIR],
    ['merge.arch-summary.name', 'Generated architecture files: keep one side, the next session rebuilds them'],
    ['merge.arch-summary.driver', 'true'],
  ]) {
    const r = git('config', k, v)
    if (!r.ok) return `git config ${k} failed: ${r.out}`
  }
  const gl = spawnSync('gitleaks', ['version'], { encoding: 'utf-8', stdio: 'pipe' })
  return gl.status === 0 ? null : 'push gate is on, but gitleaks is not installed, so every push will be blocked until it is'
}

export async function sync(): Promise<string | null> {
  if (!existsSync(join(ROOT, '.git'))) return `${ROOT} is not a git repo`
  const busy = midOperation()
  if (busy) return `a ${busy} is in progress in ${ROOT}; left untouched`

  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').out
  if (branch !== BRANCH) return `on branch '${branch}', expected '${BRANCH}'`
  if (git('config', 'core.hooksPath').out !== HOOKS_DIR) {
    const problem = install()
    if (problem) return problem
    console.log('push gate turned on')
  }

  const add = git('add', '-A', '--', '.', ...EXCLUDE)
  if (!add.ok) return `git add failed: ${add.out.slice(-300)}`
  // The excludes above only keep `git add` off held paths; a held file already staged when the job
  // started would still ride along in the commit. Drop them from the index (mixed reset, so the
  // edits stay on disk) and refuse to commit if that fails rather than push unreviewed content.
  const unstage = git('reset', '-q', '--', ...HELD)
  if (!unstage.ok) return `could not unstage held paths, so nothing was committed: ${unstage.out.slice(-300)}`
  if (!git('diff', '--cached', '--quiet').ok) {
    const commit = git('commit', '-q', '-m', `chore: nightly auto-commit of ~/.claude from ${hostname()} (git add -A; contents vary)`)
    if (!commit.ok) return `commit failed: ${commit.out.slice(-300)}`
    console.log(`committed ${git('rev-parse', '--short', 'HEAD').out}`)
  }

  const held = git('status', '--short', '--', ...HELD).out
  if (held) console.log(`held for you to review and commit:\n${held}`)

  // Two attempts: the other machine can push between our rebase and our push.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const rebased = rebaseOntoRemote()
    if (!rebased.ok) return rebased.reason
    if (git('rev-list', '--count', `${REMOTE}/${BRANCH}..HEAD`).out === '0') {
      console.log('up to date with remote; nothing to push')
      return null
    }
    const push = git('push', REMOTE, BRANCH)
    if (push.ok) { console.log(`pushed to ${REMOTE}/${BRANCH}`); return null }
    if (push.out.includes('PUSH BLOCKED')) return push.out.slice(-600)
    if (attempt === 2) return `push failed twice: ${push.out.slice(-600)}`
  }
  return null
}

/** Read by hooks/lib/sync-status.ts at session start. `at` stays at the first failure in a row. */
function recordStatus(failure: string | null): void {
  const dir = join(ROOT, 'PAI/MEMORY/STATE')
  const file = join(dir, 'sync-status.json')
  let at = new Date().toISOString()
  try {
    const prev = JSON.parse(readFileSync(file, 'utf-8')) as { ok: boolean; at: string }
    if (failure && !prev.ok) at = prev.at
  } catch { /* first run */ }
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, JSON.stringify({ ok: !failure, at, ...(failure ? { reason: failure } : {}) }) + '\n')
  } catch (e) { console.log(`could not record sync status: ${e}`) }
}

async function notify(reason: string): Promise<void> {
  try {
    const res = await fetch(NOTIFY_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: `NightlySync failed on ${hostname()}`, message: reason.slice(0, 600), severity: 'P1' }),
      signal: AbortSignal.timeout(5000),
    })
    console.log(res.ok ? `Pulse notified (HTTP ${res.status})` : `Pulse notify failed: HTTP ${res.status}`)
  } catch (e) { console.log(`Pulse notify failed: ${e}`) }
}

async function main(): Promise<number> {
  if (process.argv.includes('--install')) {
    const problem = install()
    console.log(problem ?? 'push gate on')
    return problem ? 1 : 0
  }
  console.log(`[${new Date().toISOString()}] NightlySync ${ROOT}`)
  const failure = await sync()
  recordStatus(failure)
  if (!failure) return 0
  console.log(`FAILED: ${failure}`)
  if (!process.argv.includes('--no-notify')) await notify(failure)
  return 1
}

if (import.meta.main) process.exit(await main())
