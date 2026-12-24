import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { SHIPPED_AUTO_MODE, autoModeProblems } from './auto-mode-policy'
import { mergeSettings } from './secunit-update/settings-merge'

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

// The updater's merge, run against what every published release really shipped.
describe('autoMode repair on update', () => {
  const history = join(import.meta.dir, '..', 'release-history.json')
  if (!existsSync(history)) return // not part of a public release
  const shipped = JSON.parse(readFileSync(history, 'utf-8')).settings
  const merge = (user: object) => mergeSettings({ pai: { version: '0.12.1' }, ...user }, { autoMode: SHIPPED_AUTO_MODE }, shipped, null).settings.autoMode as object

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
