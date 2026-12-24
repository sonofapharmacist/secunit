/**
 * NightlySync must never commit or push a held path.
 *
 * Two mechanisms are under test: the `:!` excludes keep `git add` off held paths, and held paths
 * that were already staged when the job started are dropped from the index again before the
 * commit, leaving their working-tree edits on disk.
 */
import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join, relative } from 'path'

const SANDBOX = mkdtempSync(join(tmpdir(), 'nightly-sync-held-'))
// sync() reads PAI_SYNC_ROOT once, when the module is loaded, so the repo path has to be fixed
// before the import and every test rebuilds the repo at that same path.
const ROOT = join(SANDBOX, 'repo')
const ORIGIN = join(SANDBOX, 'origin.git')
const HELD = ['.githooks/pre-push', '.gitleaks-push.toml', 'settings.json']

const stub = (note: string): string => `#!/bin/sh\n# ${note}\nexit 0\n`
const ORIGINAL_SETTINGS = '{"theme":"dark"}\n'
const ORIGINAL_TOML = '[detect]\n'

/** Raw output: `git status --short` marks a staged change with `M ` and an unstaged one with ` M`. */
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf-8', stdio: 'pipe', timeout: 60_000 })
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed (${r.status}): ${out.trim()}`)
  return out
}

const gitTrimmed = (cwd: string, ...args: string[]): string => git(cwd, ...args).trim()
/** Drops the trailing newline only, so the leading status column survives. */
const gitLine = (cwd: string, ...args: string[]): string => git(cwd, ...args).replace(/\n+$/, '')

/** A repo on `main` with a bare origin and one pushed commit, plus a held file in each. */
function freshRepo(): string {
  rmSync(ROOT, { recursive: true, force: true })
  rmSync(ORIGIN, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  git(SANDBOX, 'init', '--bare', '-b', 'main', ORIGIN)
  git(ROOT, 'init', '-b', 'main')
  git(ROOT, 'config', 'user.email', 'nightly@example.com')
  git(ROOT, 'config', 'user.name', 'NightlySync test')
  git(ROOT, 'config', 'commit.gpgsign', 'false')
  // sync() installs the gate itself when core.hooksPath is unset, which needs gitleaks on the box;
  // pointing it at the directory we already hold keeps that install out of the way.
  git(ROOT, 'config', 'core.hooksPath', '.githooks')

  mkdirSync(join(ROOT, '.githooks'), { recursive: true })
  mkdirSync(join(ROOT, 'notes'), { recursive: true })
  writeFileSync(join(ROOT, '.githooks', 'pre-push'), stub('as reviewed'))
  chmodSync(join(ROOT, '.githooks', 'pre-push'), 0o755)
  writeFileSync(join(ROOT, '.gitleaks-push.toml'), ORIGINAL_TOML)
  writeFileSync(join(ROOT, 'settings.json'), ORIGINAL_SETTINGS)
  writeFileSync(join(ROOT, 'notes', 'a.md'), 'a\n')
  git(ROOT, 'add', '-A')
  git(ROOT, 'commit', '-qm', 'initial')
  git(ROOT, 'remote', 'add', 'origin', ORIGIN)
  git(ROOT, 'push', '-q', 'origin', 'main')
  return gitTrimmed(ROOT, 'rev-parse', 'HEAD')
}

function write(rel: string, contents: string): void {
  writeFileSync(join(ROOT, rel), contents)
}

/** What the pushed commits changed, relative to the commit the repo started from. */
function pushedSince(base: string): string[] {
  return gitTrimmed(ORIGIN, 'diff', '--name-only', base, 'HEAD').split('\n').filter(Boolean).sort()
}

function heldStatus(): string[] {
  return HELD.map(rel => gitLine(ROOT, 'status', '--short', '--', rel))
}

afterAll(() => rmSync(SANDBOX, { recursive: true, force: true }))

test('held paths stay out of the nightly commit and the push', async () => {
  const base = freshRepo()
  process.env.PAI_SYNC_ROOT = ROOT
  const { sync } = await import('./NightlySync')

  write('notes/a.md', 'a, edited by hand\n')
  write('notes/b.md', 'brand new file\n')
  write('.githooks/pre-push', stub('unreviewed: widened the scan'))
  write('.gitleaks-push.toml', '[detect]\nno-gitignore = true\n')
  write('settings.json', '{"theme":"light"}\n')

  const logs: string[] = []
  const log = console.log
  console.log = (...args: unknown[]) => { logs.push(args.map(String).join(' ')) }
  let failure: string | null
  try {
    failure = await sync()
  } finally {
    console.log = log
  }

  expect(failure).toBeNull()
  expect(pushedSince(base)).toEqual(['notes/a.md', 'notes/b.md'])
  expect(gitTrimmed(ORIGIN, 'show', 'HEAD:.githooks/pre-push')).toBe(stub('as reviewed').trim())
  expect(gitTrimmed(ORIGIN, 'show', 'HEAD:.gitleaks-push.toml')).toBe(ORIGINAL_TOML.trim())
  expect(gitTrimmed(ORIGIN, 'show', 'HEAD:settings.json')).toBe(ORIGINAL_SETTINGS.trim())

  // The edits survive on disk, unstaged, and are named in the review report.
  expect(readFileSync(join(ROOT, '.githooks', 'pre-push'), 'utf-8')).toBe(stub('unreviewed: widened the scan'))
  expect(readFileSync(join(ROOT, '.gitleaks-push.toml'), 'utf-8')).toBe('[detect]\nno-gitignore = true\n')
  expect(heldStatus()).toEqual(HELD.map(rel => ` M ${rel}`))
  const report = logs.join('\n')
  expect(report).toContain('held for you to review')
  for (const rel of HELD) expect(report).toContain(rel)
}, 60_000)

test('a held file staged before the job ran is not committed', async () => {
  const base = freshRepo()
  process.env.PAI_SYNC_ROOT = ROOT
  const { sync } = await import('./NightlySync')

  write('notes/a.md', 'a, edited by hand\n')
  write('settings.json', '{"theme":"light","note":"hand edited"}\n')
  write('.githooks/pre-push', stub('unreviewed'))
  write('.gitleaks-push.toml', '[detect]\nno-gitignore = true\n')
  git(ROOT, 'add', '--', ...HELD)

  expect(await sync()).toBeNull()

  expect(pushedSince(base)).toEqual(['notes/a.md'])
  expect(git(ROOT, 'diff', '--cached', '--name-only')).toBe('')
  expect(readFileSync(join(ROOT, 'settings.json'), 'utf-8')).toBe('{"theme":"light","note":"hand edited"}\n')
  expect(gitLine(ROOT, 'status', '--short', '--', 'settings.json')).toBe(' M settings.json')
  expect(heldStatus()).toEqual(HELD.map(rel => ` M ${rel}`))
}, 60_000)

test('a run whose only change is held commits and pushes nothing', async () => {
  const base = freshRepo()
  process.env.PAI_SYNC_ROOT = ROOT
  const { sync } = await import('./NightlySync')

  write('settings.json', '{"theme":"light"}\n')
  git(ROOT, 'add', '--', 'settings.json')

  expect(await sync()).toBeNull()

  expect(gitTrimmed(ROOT, 'rev-parse', 'HEAD')).toBe(base)
  expect(gitTrimmed(ORIGIN, 'rev-parse', 'main')).toBe(base)
  expect(gitLine(ROOT, 'status', '--short', '--', 'settings.json')).toBe(' M settings.json')
}, 60_000)
test('a change under hooks/lib/ is held, not laundered into the canary baseline', async () => {
  const base = freshRepo()
  mkdirSync(join(ROOT, 'hooks', 'lib'), { recursive: true })
  write('hooks/lib/paths.ts', 'export const x = 1\n')
  git(ROOT, 'add', '-A'); git(ROOT, 'commit', '-qm', 'lib'); git(ROOT, 'push', '-q', 'origin', 'main')
  const libBase = gitTrimmed(ROOT, 'rev-parse', 'HEAD')
  process.env.PAI_SYNC_ROOT = ROOT
  const { sync } = await import('./NightlySync')

  write('notes/a.md', 'a, edited\n')
  write('hooks/lib/paths.ts', 'export const x = 1\n// tampered\n')
  expect(await sync()).toBeNull()

  expect(pushedSince(libBase)).toEqual(['notes/a.md'])
  expect(gitTrimmed(ORIGIN, 'show', 'HEAD:hooks/lib/paths.ts')).toBe('export const x = 1')
  expect(gitLine(ROOT, 'status', '--short', '--', 'hooks/lib/paths.ts')).toBe(' M hooks/lib/paths.ts')
  expect(base).toBeTruthy()
}, 60_000)

test('HELD covers everything HookCanary watches under hooks/ and settings.json', async () => {
  const { HELD: held } = await import('./NightlySync')
  const canary = readFileSync(join(import.meta.dir, '..', '..', 'hooks', 'HookCanary.hook.ts'), 'utf-8')
  const watched = JSON.parse((canary.match(/CANARY_PATHS\s*=\s*(\[[^\]]*\])/)?.[1] ?? '[]').replace(/'/g, '"')) as string[]
  expect(watched.length).toBeGreaterThan(0)
  for (const p of watched.filter(p => p.startsWith('hooks') || p === 'settings.json'))
    expect(held.some((h: string) => p.replace(/\/$/, '') === h || p.startsWith(`${h}/`))).toBe(true)
})

test('HELD covers every file the security hooks import, including those outside hooks/', async () => {
  const { HELD: held } = await import('./NightlySync')
  const root = join(import.meta.dir, '..', '..')
  const transpiler = new Bun.Transpiler({ loader: 'ts' })
  const queue = ['SecurityPipeline', 'ContentScanner', 'SmartApprover', 'PromptGuard', 'CanarySession', 'HookCanary', 'SettingsIntegrityCheck', 'ConfigAudit']
    .map(n => join(root, 'hooks', `${n}.hook.ts`))
  const seen = new Set(queue)
  while (queue.length > 0) {
    const file = queue.pop()!
    for (const { path } of transpiler.scanImports(readFileSync(file, 'utf-8').replace(/^#!.*/, ''))) {
      if (!path.startsWith('.')) continue
      const target = Bun.resolveSync(path, dirname(file))
      if (!seen.has(target)) { seen.add(target); queue.push(target) }
    }
  }
  const files = [...seen].map(f => relative(root, f))
  expect(files).toContain('PAI/TOOLS/Inference.ts') // the walk really leaves hooks/
  expect(files.filter(f => !held.some(h => f === h || f.startsWith(`${h}/`)))).toEqual([])
})
