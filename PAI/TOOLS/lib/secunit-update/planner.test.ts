import { describe, expect, test } from 'bun:test'
import { addRelease, assertSafePath, classify, emptyHistory, parseManifest, serializeManifest, type Manifest } from './manifest'
import { plan, type PlanInput } from './planner'

const PATH = 'PAI/TOOLS/x.ts'
/** One path, described by what each side holds. Letters stand for contents; '-' is missing. */
function decide(o: { released?: string; past: string; here: string; record?: string | null; path?: string; registered?: boolean; zone?: boolean; link?: string }) {
  const path = o.path ?? PATH
  const history = emptyHistory()
  for (const [i, h] of [...o.past].entries()) addRelease(history, `${i}`, { [path]: h }, {})
  const manifest: Manifest = { format: 1, version: 'new', files: {}, history }
  if (o.released) manifest.files[path] = { sha256: o.released, class: classify(path) }
  const input: PlanInput = {
    manifest, installed: () => (o.here === '-' ? null : o.here), userZoneExists: () => o.zone ?? true,
    record: o.record === undefined || o.record === null ? null : o.record === '-' ? {} : { [path]: o.record },
    registered: new Set(o.registered ? [path] : []), symlinkOn: () => o.link ?? null,
  }
  const steps = plan(input)
  expect(steps.length).toBeLessThanOrEqual(1)
  return steps[0]?.action ?? 'nothing'
}

describe('plan: a file the release ships', () => {
  // N = new content, A/B = older shipped contents, U = the user's edit
  const cases: Array<[string, Parameters<typeof decide>[0], string]> = [
    ['already current', { released: 'N', past: 'A', here: 'N' }, 'nothing'],
    ['unedited, no record', { released: 'N', past: 'AB', here: 'A' }, 'replace'],
    ['unedited, with record', { released: 'N', past: 'AB', here: 'B', record: 'B' }, 'replace'],
    ['new file, missing', { released: 'N', past: '', here: '-' }, 'add'],
    ['new file, missing, record lacks it', { released: 'N', past: '', here: '-', record: '-' }, 'add'],
    ['new path already used by the user', { released: 'N', past: '', here: 'U' }, 'conflict'],
    ['missing, no record', { released: 'N', past: 'A', here: '-' }, 'add'],
    ['deleted by the user', { released: 'N', past: 'A', here: '-', record: 'A' }, 'keep-deleted'],
    ['deleted by the user but registered as a hook', { released: 'N', past: 'A', here: '-', record: 'A', registered: true }, 'add'],
    ['edited, release changed it', { released: 'N', past: 'A', here: 'U', record: 'A' }, 'conflict'],
    ['edited, release did not change it', { released: 'A', past: 'A', here: 'U', record: 'A' }, 'nothing'],
    ['edited, no record, never changed in any release', { released: 'A', past: 'A', here: 'U' }, 'nothing'],
    ['edited, no record, changed at some point', { released: 'N', past: 'A', here: 'U' }, 'conflict'],
    ['edited, no record, release went back to an old version', { released: 'A', past: 'AB', here: 'U' }, 'conflict'],
    ['edited, record says unchanged although older releases differ', { released: 'B', past: 'AB', here: 'U', record: 'B' }, 'nothing'],
    ['behind a symlink', { released: 'N', past: 'A', here: 'A', link: 'hooks' }, 'symlink'],
  ]
  for (const [name, input, want] of cases) test(name, () => expect(decide(input)).toBe(want as never))
})

describe('plan: a file the release dropped', () => {
  test('unedited is removed', () => expect(decide({ past: 'AB', here: 'A' })).toBe('remove'))
  test('edited is kept and reported', () => expect(decide({ past: 'A', here: 'U' })).toBe('keep-dropped'))
  test('unedited but still registered as a hook is kept', () => expect(decide({ past: 'AB', here: 'A', registered: true })).toBe('keep-dropped'))
  test('edited and registered as a hook is kept', () => expect(decide({ past: 'A', here: 'U', registered: true })).toBe('keep-dropped'))
  test('registered and already gone', () => {
    const path = 'hooks/pre-tool.ts'
    const history = emptyHistory(); addRelease(history, '1', { [path]: 'A' }, {})
    const manifest: Manifest = { format: 1, version: 'n', files: {}, history }
    expect(plan({ manifest, installed: () => null, record: null, userZoneExists: () => true, registered: new Set([path]) })).toEqual([])
  })
  test('already gone', () => expect(decide({ past: 'A', here: '-' })).toBe('nothing'))
  test('same file under another spelling is not removed', () => {
    const history = emptyHistory(); addRelease(history, '1', { 'PAI/Pulse/a.ts': 'A' }, {})
    const manifest: Manifest = { format: 1, version: 'n', files: { 'PAI/PULSE/a.ts': { sha256: 'A', class: 'code' } }, history }
    expect(plan({ manifest, installed: () => 'A', record: null, userZoneExists: () => true, registered: new Set() })).toEqual([])
  })
  test('a registered script the release dropped is kept and marked as security', () => {
    const path = 'hooks/pre-tool.ts'
    const history = emptyHistory(); addRelease(history, '1', { [path]: 'A' }, {})
    const manifest: Manifest = { format: 1, version: 'n', files: {}, history }
    expect(plan({ manifest, installed: () => 'A', record: null, userZoneExists: () => true, registered: new Set([path]) })).toEqual([{ path, action: 'keep-dropped', security: true }])
  })
  test('a security script the release dropped and nobody registered is still removed', () => {
    const path = 'hooks/security/pipeline.ts'
    const history = emptyHistory(); addRelease(history, '1', { [path]: 'A' }, {})
    const manifest: Manifest = { format: 1, version: 'n', files: {}, history }
    expect(plan({ manifest, installed: () => 'A', record: null, userZoneExists: () => true, registered: new Set() })).toEqual([{ path, action: 'remove', security: true }])
  })
})

describe('plan: file classes', () => {
  const user = 'PAI/USER/TELOS/README.md', gen = 'PAI/DOCUMENTATION/ARCHITECTURE_SUMMARY.md', log = 'skills/PAIUpgrade/Logs/run-history.jsonl'
  test('user files are never replaced, removed or restored', () => {
    expect(decide({ path: user, released: 'N', past: 'A', here: 'A' })).toBe('nothing')
    expect(decide({ path: user, released: 'N', past: 'A', here: 'U' })).toBe('nothing')
    expect(decide({ path: user, released: 'N', past: 'A', here: '-' })).toBe('nothing')
    expect(decide({ path: user, past: 'A', here: 'A' })).toBe('nothing')
  })
  test('user files are added when the whole zone is missing', () => expect(decide({ path: user, released: 'N', past: '', here: '-', zone: false })).toBe('add'))
  test('generated files take the release copy', () => expect(decide({ path: gen, released: 'N', past: 'A', here: 'U' })).toBe('replace'))
  test('runtime files are kept once written to', () => {
    expect(decide({ path: log, released: 'N', past: 'A', here: 'U' })).toBe('nothing')
    expect(decide({ path: log, released: 'N', past: 'A', here: 'A' })).toBe('replace')
    expect(decide({ path: log, past: 'A', here: 'U' })).toBe('nothing')
  })
  test('PULSE.toml and the Aphorisms database are compared like code', () => {
    expect([classify('PAI/PULSE/PULSE.toml'), classify('skills/Aphorisms/Database/aphorisms.md')]).toEqual(['code', 'code'])
  })
  test('a security conflict is marked', () => {
    const history = emptyHistory(); addRelease(history, '1', { 'hooks/security/pipeline.ts': 'A' }, {})
    const manifest: Manifest = { format: 1, version: 'n', files: { 'hooks/security/pipeline.ts': { sha256: 'N', class: 'code' } }, history }
    expect(plan({ manifest, installed: () => 'U', record: null, userZoneExists: () => true, registered: new Set() })).toEqual([{ path: 'hooks/security/pipeline.ts', action: 'conflict', security: true }])
  })
})

describe('manifest paths', () => {
  test('rejects anything that could leave the install root', () => {
    for (const p of ['', '/etc/passwd', '../x', 'a/../../x', 'a//b', './a', 'C:/x', 'a\\..\\b', 'a\0b']) expect(() => assertSafePath(p)).toThrow('unsafe path')
    const m = { format: 1, version: '1', files: { '../x': { sha256: 'A', class: 'code' as const } }, history: emptyHistory() }
    expect(() => parseManifest(serializeManifest(m))).toThrow('unsafe path')
    expect(() => parseManifest(serializeManifest({ ...m, files: {}, history: { ...emptyHistory(), files: { '/etc/x': ['A'] } } }))).toThrow('unsafe path')
  })
  test('survives a round trip', () => {
    const history = emptyHistory(); addRelease(history, '1', { 'a.ts': 'A', 'gone.ts': 'G' }, { x: 1 })
    const m: Manifest = { format: 1, version: '2', files: { 'a.ts': { sha256: 'B', class: 'code' }, 'PAI/USER/u.md': { sha256: 'U', class: 'user' } }, history }
    expect(parseManifest(serializeManifest(m))).toEqual(m)
  })
  test('accepts normal paths', () => expect(() => assertSafePath('PAI/TOOLS/lib/a..b.ts')).not.toThrow())
})
