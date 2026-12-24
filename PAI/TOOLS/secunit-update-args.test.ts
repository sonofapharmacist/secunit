/** Argument parsing of the updater as a user's shell would hit it: an empty variable, or a flag in the way of a value. */
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { release, S2, V2 } from './lib/secunit-update/apply.fixture'

const script = join(import.meta.dir, 'SecunitUpdate.ts')
const top = mkdtempSync(join(tmpdir(), 'secunit-args-'))
afterAll(() => rmSync(top, { recursive: true, force: true }))
const source = join(top, 'release')
release(source, '2', V2, S2, [])

let n = 0
const fresh = () => { const dir = join(top, `dir${n++}`); mkdirSync(dir); return dir }
/**
 * Runs the script as a child process, always with --check so nothing is written, against a home of its own
 * that starts empty. Every path it could touch stays inside `top`.
 */
const run = (...args: string[]) => {
  const home = fresh()
  const r = Bun.spawnSync([process.execPath, script, '--check', ...args], { cwd: top, env: { ...process.env, HOME: home }, stdout: 'pipe', stderr: 'pipe' })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), home }
}
const untouched = (r: ReturnType<typeof run>, ...dirs: string[]) => { for (const d of [r.home, ...dirs]) expect(readdirSync(d)).toEqual([]) }

describe('a value-taking flag with nothing to take', () => {
  test('the last argument is refused, before any work', () => {
    for (const f of ['--root', '--source']) {
      const r = run(f)
      expect(r.code).toBe(2)
      expect(r.err.split('\n')[0]).toBe(`${f} needs a value`)
      expect(r.err).toContain('Usage: bash install.sh [--check | --rollback] [--yes]')
      expect(r.out).toBe('')
      untouched(r)
    }
  })
  test('a flag standing where the value belongs is refused too', () => {
    for (const next of [['--check'], ['--rollback'], ['--yes'], ['--source'], ['--root'], ['--nope']]) {
      const r = run('--root', ...next)
      expect([r.code, r.out]).toEqual([2, ''])
      expect(r.err.split('\n')[0]).toBe('--root needs a value')
      untouched(r)
    }
    const r = run('--source', '--check')
    expect([r.code, r.out]).toEqual([2, ''])
    expect(r.err.split('\n')[0]).toBe('--source needs a value')
    untouched(r)
  })
  test('an empty value is refused, not read as the current directory', () => {
    for (const f of ['--root', '--source']) {
      const r = run(f, '')
      expect([r.code, r.out]).toEqual([2, ''])
      expect(r.err.split('\n')[0]).toBe(`${f} needs a value`)
      untouched(r)
    }
  })
  test('the message names the flag that is short, not the one behind it', () => {
    expect(run('--root', '--source').err.split('\n')[0]).toBe('--root needs a value')
    expect(run('--source', '--root').err.split('\n')[0]).toBe('--source needs a value')
  })
})

describe('a value-taking flag with a value', () => {
  test('an ordinary path is still read as the value', () => {
    const root = fresh(), r = run('--source', source, '--root', root)
    expect([r.code, r.err]).toEqual([0, ''])
    expect(r.out).toContain('secunit (not installed) → 2')
    expect(r.out).toContain('Nothing was changed')
    untouched(r, root)
  })
  test('the two flags in either order behave the same', () => {
    const a = run('--source', source, '--root', fresh()), b = run('--root', fresh(), '--source', source)
    expect([a.code, a.out]).toEqual([0, b.out])
  })
  test('a value holding a space is one value, not two arguments', () => {
    expect(run('--root', join(top, 'a dir'), '--source', source).code).toBe(0)
  })
})

describe('the other exit codes still mean what they say', () => {
  test('1 is a run that failed: an unreadable source', () => {
    const r = run('--source', join(top, 'nowhere'))
    expect([r.code, r.out]).toEqual([1, ''])
    expect(r.err).toContain('secunit-manifest.json')
  })
  test('2 is still bad arguments, for the reasons it always was', () => {
    const unknown = run('--nope'), both = run('--check', '--rollback')
    expect([unknown.code, both.code]).toEqual([2, 2])
    expect(unknown.err).toContain('Unknown: --nope')
    expect(unknown.err).toContain('Usage: bash install.sh [--check | --rollback] [--yes]')
    expect(both.err).toContain('Usage: bash install.sh [--check | --rollback] [--yes]')
  })
})