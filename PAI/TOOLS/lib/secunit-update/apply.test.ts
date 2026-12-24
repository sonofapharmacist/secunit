import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { mergedSettingsFile, prepare, rollback, withLock } from './apply'
import { options, release, S1, S2, snapshot, update, V1, V2, write } from './apply.fixture'

const top = mkdtempSync(join(tmpdir(), 'secunit-update-'))
afterAll(() => rmSync(top, { recursive: true, force: true }))
const r1 = join(top, 'r1'), r2 = join(top, 'r2')
release(r1, '1', V1, S1, [])
release(r2, '2', V2, S2, [['1', V1, S1]])
let root = '', n = 0
/** An install from before the updater existed: files and settings, no record. */
const legacy = () => { write(root, V1); write(root, { 'settings.json': JSON.stringify(S1) }) }
beforeEach(() => { root = join(top, `root${n++}`); mkdirSync(root) })
const read = (p: string) => readFileSync(join(root, p), 'utf-8')
const settings = () => JSON.parse(read('settings.json'))
const undo = () => withLock(root, () => rollback(options(r2, root)))
const backups = () => readdirSync(join(root, '.secunit/backups'))

describe('update', () => {
  test('an unedited legacy install becomes the new release', () => {
    legacy(); update(options(r2, root))
    for (const [p, text] of Object.entries(V2)) if (!/^PAI\/(USER|MEMORY)/.test(p)) expect(read(p)).toBe(text)
    expect(existsSync(join(root, 'PAI/TOOLS/dropped.ts'))).toBe(false); expect(existsSync(join(root, 'PAI/TOOLS/old'))).toBe(false)
    expect(settings()).toEqual(S2); expect(read('hooks/node_modules/marker')).toBe('{"v":2}')
  })
  test('user zones, unknown files and edits are untouched', () => {
    legacy()
    write(root, { 'PAI/USER/About.md': 'me', 'PAI/USER/new.md': 'n', 'PAI/MEMORY/note.md': 'm', 'hooks/mine.ts': 'x', 'CLAUDE.md': 'my doctrine', 'PAI/TOOLS/same.ts': 'edited', 'PAI/TOOLS/dropped.ts': 'edited too' })
    const p = prepare(options(r2, root)); const dir = update(options(r2, root))!
    expect([read('PAI/USER/About.md'), read('PAI/USER/new.md'), read('PAI/MEMORY/note.md'), read('PAI/MEMORY/README.md'), read('hooks/mine.ts'), read('CLAUDE.md'), read('PAI/TOOLS/same.ts'), read('PAI/TOOLS/dropped.ts')])
      .toEqual(['me', 'n', 'm', 'memory', 'x', 'my doctrine', 'edited', 'edited too'])
    expect(p.steps.filter((s) => ['conflict', 'keep-dropped'].includes(s.action)).map((s) => `${s.action} ${s.path}`).sort()).toEqual(['conflict CLAUDE.md', 'keep-dropped PAI/TOOLS/dropped.ts'])
    expect(readFileSync(join(dir, 'new/CLAUDE.md'), 'utf-8')).toBe('doctrine 2')
  })
  test('a deleted file stays deleted once an update is on record', () => {
    update(options(r1, root)); unlinkSync(join(root, 'PAI/TOOLS/tool.ts')); update(options(r2, root))
    expect(existsSync(join(root, 'PAI/TOOLS/tool.ts'))).toBe(false)
  })
  test('the second run changes nothing at all', () => {
    legacy(); write(root, { 'CLAUDE.md': 'mine' }); update(options(r2, root)); const before = snapshot(root, true)
    expect(update(options(r2, root))).toBeNull(); expect(snapshot(root, true)).toEqual(before)
  })
  test('a fresh install puts everything in place, executable bits included', () => {
    update(options(r1, root)); const { ['settings.json']: s, ...files } = snapshot(root)
    expect(Object.keys(files).filter((p) => !p.includes('node_modules')).sort()).toEqual(Object.keys(V1).sort())
    expect(files['hooks/SecurityPipeline.hook.ts'].startsWith('755')).toBe(true); expect(JSON.parse(s.slice(4))).toEqual(S1)
  })
  test('--check writes nothing', () => { legacy(); const before = snapshot(root, true); prepare(options(r2, root)); expect(snapshot(root, true)).toEqual(before) })
  test('files are never written through a symlink', () => {
    legacy(); const real = join(top, `dotfiles${n}`); renameSync(join(root, 'hooks'), real); symlinkSync(real, join(root, 'hooks')); const before = snapshot(real)
    const p = prepare(options(r2, root)); update(options(r2, root))
    expect(snapshot(real)).toEqual(before); expect(p.steps.filter((s) => s.action === 'symlink')).toEqual([{ path: 'hooks', action: 'symlink', security: true }])
  })
  test('a symlinked settings.json is left alone, and the merge is saved for the user', () => {
    legacy(); mkdirSync(join(root, 'dot')); renameSync(join(root, 'settings.json'), join(root, 'dot/settings.json')); symlinkSync('dot/settings.json', join(root, 'settings.json'))
    const p = prepare(options(r2, root)); expect([p.settingsChanged, p.settingsHeld]).toEqual([false, true])
    update(options(r2, root))
    expect(readlinkSync(join(root, 'settings.json'))).toBe('dot/settings.json'); expect(settings()).toEqual(S1)
    expect(JSON.parse(readFileSync(mergedSettingsFile(root), 'utf-8'))).toEqual(S2)
  })
  test('a symlinked settings.json survives a failed update, and the next run works', () => {
    legacy(); mkdirSync(join(root, 'dot')); renameSync(join(root, 'settings.json'), join(root, 'dot/settings.json')); symlinkSync('dot/settings.json', join(root, 'settings.json'))
    expect(() => update(options(r2, root, { installDeps: () => { throw new Error('offline') } }))).toThrow('previous version was restored')
    update(options(r2, root)); expect(read('hooks/security/extra.ts')).toBe(V2['hooks/security/extra.ts']); expect(readlinkSync(join(root, 'settings.json'))).toBe('dot/settings.json')
  })
  test('a broken symlink an old release shipped is removed, and undo brings it back', () => {
    const src = join(top, `links${n}`); release(src, '2', V2, S2, [['1', { ...V1, 'skills/.cursor/rule.mdc': '/build/machine/rule' }, S1]])
    legacy(); mkdirSync(join(root, 'skills/.cursor'), { recursive: true }); symlinkSync('/build/machine/rule', join(root, 'skills/.cursor/rule.mdc'))
    update(options(src, root)); expect(existsSync(join(root, 'skills'))).toBe(false)
    undo(); expect(snapshot(root)['skills/.cursor/rule.mdc']).toBe('-> /build/machine/rule')
  })
})

describe('undo', () => {
  test('restores files, settings and version exactly', () => {
    legacy(); write(root, { 'CLAUDE.md': 'mine', 'settings.json': `${JSON.stringify(S1, null, 3)}\n\n` }); chmodSync(join(root, 'settings.json'), 0o600)
    const before = snapshot(root); update(options(r2, root)); expect(settings().pai.version).toBe('2'); undo()
    const after = snapshot(root); for (const p of Object.keys(after)) if (p.includes('node_modules')) delete after[p]
    expect(after).toEqual(before)
  })
  test('edits made after the update are saved, not lost', () => {
    legacy(); update(options(r2, root)); write(root, { 'PAI/TOOLS/tool.ts': 'later edit', 'PAI/TOOLS/new.ts': 'later too' })
    const r = undo(); expect(read('PAI/TOOLS/tool.ts')).toBe('tool 1')
    expect([readFileSync(join(r.dir, 'after/PAI/TOOLS/tool.ts'), 'utf-8'), readFileSync(join(r.dir, 'after/PAI/TOOLS/new.ts'), 'utf-8')]).toEqual(['later edit', 'later too'])
  })
  test('every run keeps its own backup, and undo walks back through them', () => {
    legacy(); update(options(r2, root)); write(root, { 'settings.json': JSON.stringify({ ...settings(), extra: undefined, hooks: {} }) }); const first = backups()
    undo(); update(options(r2, root)); expect(backups().length).toBe(first.length + 1); expect(backups()).toContain(first[0])
  })
  test('with nothing to undo, it says so', () => { legacy(); expect(undo).toThrow('no update to undo') })
  /** Runs the fixture child, killed just before its nth disk change. False once it finishes without being killed. */
  const killedAt = (i: number, mode = 'update') => {
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, 'apply.fixture.ts'), r2, root, String(i), mode], { stdout: 'pipe', stderr: 'pipe' })
    if (child.stdout.toString().includes('finished')) return false
    expect(child.signalCode).toBe('SIGKILL'); return true
  }
  test('undo after a killed update undoes that update only, not the one before it', () => {
    let checked = 0
    for (let i = 1; ; i++) {
      root = join(top, `undo-killed${i}`); mkdirSync(root); update(options(r1, root)); const v1 = snapshot(root)
      if (!killedAt(i)) break
      if (!prepare(options(r2, root)).interrupted) continue
      const r = undo(); checked++
      expect(r.interrupted).toBe(true); expect(r.to).toBe('1')
      const now = snapshot(root); for (const p of Object.keys(now)) if (p.includes('node_modules')) delete now[p]
      for (const p of Object.keys(v1)) if (p.includes('node_modules')) delete v1[p]
      expect(now).toEqual(v1)
    }
    expect(checked).toBeGreaterThan(5)
  }, 60_000)
  test('undo after a killed first update restores the legacy install instead of failing', () => {
    legacy(); const before = snapshot(root); let i = 1
    while (killedAt(i) && !prepare(options(r2, root)).interrupted) { root = join(top, `legacy-killed${n}-${++i}`); mkdirSync(root); legacy() }
    expect(undo().interrupted).toBe(true)
    const now = snapshot(root); for (const p of Object.keys(now)) if (p.includes('node_modules')) delete now[p]
    expect(now).toEqual(before)
  })
  test('an undo killed at any step is finished by the next run, dependencies included', () => {
    let kills = 0
    for (let i = 1; ; i++) {
      root = join(top, `undo-kill${i}`); mkdirSync(root); legacy(); const original = snapshot(root); update(options(r2, root))
      if (!killedAt(i, 'rollback')) break
      kills++
      expect(prepare(options(r2, root)).interrupted).not.toBeNull()
      // Finishing the undo must reach the original files and put the old dependencies back.
      const r = undo(); expect(r.interrupted).toBe(true); expect(read('hooks/node_modules/marker')).toBe('{"v":1}')
      const back = snapshot(root); for (const p of Object.keys(back)) if (p.includes('node_modules')) delete back[p]
      expect(back).toEqual(original)
      // And an update after that gets the whole new release, security hook working.
      update(options(r2, root)); expect(read('hooks/security/extra.ts')).toBe(V2['hooks/security/extra.ts']); expect(read('hooks/node_modules/marker')).toBe('{"v":2}')
      const hook = Bun.spawnSync([process.execPath, join(root, 'hooks/SecurityPipeline.hook.ts')], { stdout: 'pipe', stderr: 'pipe' })
      expect(`${i}: ${hook.exitCode} ${hook.stdout}`).toMatch(/: 0 gate 2/)
    }
    expect(kills).toBeGreaterThan(5)
  }, 60_000)
})

describe('failure', () => {
  const unchanged = (run: () => unknown, message: string | RegExp) => { const before = snapshot(root); expect(run).toThrow(message); expect(snapshot(root)).toEqual(before) }
  test('broken settings.json stops the run', () => { legacy(); write(root, { 'settings.json': '{ "a": 1,, }' }); unchanged(() => update(options(r2, root)), 'not valid JSON') })
  test('a damaged clone stops the run', () => {
    legacy(); const bad = join(top, `bad${n}`); release(bad, '2', V2, S2, [['1', V1, S1]]); writeFileSync(join(bad, 'PAI/TOOLS/tool.ts'), 'tampered')
    unchanged(() => update(options(bad, root)), "don't match this release")
  })
  test('a failed dependency install puts everything back', () => {
    legacy(); let first = true
    unchanged(() => update(options(r2, root, { installDeps: () => { if (first) { first = false; throw new Error('offline') } } })), 'previous version was restored')
    expect(settings().pai.version).toBe('1')
  })
  test('an error at any step leaves the old version', () => {
    let total = 0; legacy(); update(options(r2, root, { onStep: () => { total++ } })); expect(total).toBeGreaterThan(10)
    for (let i = 1; i <= total; i++) {
      root = join(top, `fail${n}-${i}`); mkdirSync(root); legacy(); const before = snapshot(root); let count = 0
      expect(() => update(options(r2, root, { onStep: () => { if (++count === i) throw new Error('ENOSPC') } }))).toThrow()
      const after = snapshot(root); for (const p of Object.keys(after)) if (p.includes('node_modules')) delete after[p]
      expect(after).toEqual(before)
    }
  })
  test('a read-only target fails without changes', () => {
    if (process.getuid?.() === 0) return
    legacy(); chmodSync(root, 0o555); try { unchanged(() => update(options(r2, root)), /EACCES|EROFS/) } finally { chmodSync(root, 0o755) }
  })
  test('a second update is refused while one runs, and a dead lock is cleared', () => {
    legacy(); mkdirSync(join(root, '.secunit')); const lock = join(root, '.secunit/lock')
    writeFileSync(join(top, 'SecunitUpdate.ts'), 'setTimeout(() => {}, 20000)')
    const other = Bun.spawn([process.execPath, join(top, 'SecunitUpdate.ts'), '--root', root])
    writeFileSync(lock, String(other.pid)); try { unchanged(() => update(options(r2, root)), 'another secunit update is running') } finally { other.kill() }
    // A process ID that now belongs to some other program doesn't count.
    writeFileSync(lock, String(process.ppid)); update(options(r2, root)); expect(settings().pai.version).toBe('2'); expect(existsSync(lock)).toBe(false)
    expect(existsSync(`${lock}.takeover`)).toBe(false)
  })
  test('an update run from a path with spaces still counts as running', () => {
    legacy(); mkdirSync(join(root, '.secunit')); const lock = join(root, '.secunit/lock'); const spaced = join(top, `with space ${n}`)
    mkdirSync(spaced); writeFileSync(join(spaced, 'SecunitUpdate.ts'), 'setTimeout(() => {}, 20000)')
    const other = Bun.spawn([process.execPath, join(spaced, 'SecunitUpdate.ts'), '--root', root])
    writeFileSync(lock, String(other.pid)); try { unchanged(() => update(options(r2, root)), 'another secunit update is running') } finally { other.kill() }
  })
  test('a shell that only mentions the script is not an update', () => {
    legacy(); mkdirSync(join(root, '.secunit')); const lock = join(root, '.secunit/lock')
    const shell = Bun.spawn(['bash', '-c', 'sleep 20; true # bun SecunitUpdate.ts --root x'])
    writeFileSync(lock, String(shell.pid)); try { update(options(r2, root)); expect(settings().pai.version).toBe('2') } finally { shell.kill() }
  })
  test('only one run takes over a dead lock', () => {
    legacy(); mkdirSync(join(root, '.secunit')); const lock = join(root, '.secunit/lock')
    writeFileSync(lock, String(process.ppid)); writeFileSync(`${lock}.takeover`, '')
    unchanged(() => update(options(r2, root)), 'another secunit update is starting')
  })
})

test('killed at every step: the security hook still runs, and the next run finishes', () => {
  legacy(); const original = snapshot(root); update(options(r2, root)); const want = snapshot(root)
  let kills = 0
  for (let i = 1; ; i++) {
    root = join(top, `kill${i}`); mkdirSync(root); legacy()
    const child = Bun.spawnSync([process.execPath, join(import.meta.dir, 'apply.fixture.ts'), r2, root, String(i)], { stdout: 'pipe', stderr: 'pipe' })
    if (child.stdout.toString().includes('finished')) break
    kills++; expect(child.signalCode).toBe('SIGKILL')
    const hook = Bun.spawnSync([process.execPath, join(root, 'hooks/SecurityPipeline.hook.ts')], { stdout: 'pipe', stderr: 'pipe' })
    expect(`${i}: ${hook.exitCode} ${hook.stdout}`).toMatch(/: 0 gate [12]/)
    update(options(r2, root)); expect(snapshot(root)).toEqual(want)
    // Undo must reach the original, not the half-updated state the kill left behind.
    undo(); const back = snapshot(root); for (const p of Object.keys(back)) if (p.includes('node_modules')) delete back[p]
    expect(back).toEqual(original)
  }
  expect(kills).toBeGreaterThan(10)
}, 60_000)
