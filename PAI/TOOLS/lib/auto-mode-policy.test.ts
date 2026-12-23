import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { SHIPPED_AUTO_MODE, autoModeProblems } from './auto-mode-policy'

const CURL = 'Running bun, bunx, git, curl, wrangler, and standard CLI tools is safe in this trusted workspace'
const THIRD_PARTY = 'Source control: github.com/danielmiessler'

describe('autoModeProblems', () => {
  test('accepts the shipped block', () => expect(autoModeProblems({ autoMode: SHIPPED_AUTO_MODE })).toEqual([]))
  test('rejects a missing or malformed block', () => {
    for (const s of [null, {}, { autoMode: [] }, { autoMode: 'x' }, { autoMode: {} }]) expect(autoModeProblems(s).length).toBeGreaterThan(0)
  })
  test('rejects a list without $defaults', () =>
    expect(autoModeProblems({ autoMode: { allow: [], environment: ['$defaults'] } }).join()).toContain('lacks "$defaults"'))
  test('rejects an extra entry beside $defaults', () =>
    expect(autoModeProblems({ autoMode: { allow: ['$defaults', CURL], environment: ['$defaults'] } }).join()).toContain('unreviewed entry'))
  test('rejects an extra list', () =>
    expect(autoModeProblems({ autoMode: { ...SHIPPED_AUTO_MODE, soft_deny: [] } }).join()).toContain('autoMode.soft_deny'))
})

// Runs the real merge script embedded in install.sh, not a copy of it.
describe('install.sh autoMode repair', () => {
  const dir = mkdtempSync(join(tmpdir(), 'automode-'))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))
  const script = /<< 'PYEOF'\n([\s\S]*?)\nPYEOF/.exec(readFileSync(join(import.meta.dir, '..', '..', 'install.sh'), 'utf-8'))![1]
  const merge = (user: object) => {
    const dest = join(dir, 'dest.json'), tmpl = join(dir, 'tmpl.json')
    writeFileSync(dest, JSON.stringify(user))
    writeFileSync(tmpl, JSON.stringify({ autoMode: SHIPPED_AUTO_MODE }))
    const r = Bun.spawnSync(['python3', '-', dest, tmpl], { stdin: Buffer.from(script), stdout: 'pipe', stderr: 'pipe' })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return JSON.parse(readFileSync(dest, 'utf-8')).autoMode
  }

  test('seeds the shipped block when absent', () => expect(merge({})).toEqual(SHIPPED_AUTO_MODE))
  test('removes retired entries, keeps the user\'s, restores $defaults', () =>
    expect(merge({ autoMode: { allow: [CURL, 'mine'], environment: [THIRD_PARTY], hard_deny: ['x'] } }))
      .toEqual({ allow: ['$defaults', 'mine'], environment: ['$defaults'], hard_deny: ['x'] }))
  test('leaves a list secunit never wrote alone', () => {
    const own = { allow: ['mine'], environment: ['$defaults', 'Source control: github.com/me'] }
    expect(merge({ autoMode: own })).toEqual(own)
  })
  test('is idempotent', () => {
    const once = merge({ autoMode: { allow: [CURL], environment: [THIRD_PARTY] } })
    expect(merge({ autoMode: once })).toEqual(once)
  })
})
