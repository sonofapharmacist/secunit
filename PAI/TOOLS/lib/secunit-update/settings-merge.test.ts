import { describe, expect, test } from 'bun:test'
import { addRelease, emptyHistory } from './manifest'
import { mergeSettings, registeredScripts } from './settings-merge'

const hook = (command: string, extra = {}) => ({ type: 'command', command, ...extra })
const SEC = hook('$HOME/.claude/hooks/SecurityPipeline.hook.ts', { timeout: 10 })
const OLD = { pai: { version: '1' }, statusLine: { type: 'command', command: 'ours-1' }, env: { API: '1', GONE: 'x' }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [SEC, hook('retired.ts')] }] }, autoMode: { allow: ['curl is safe'], environment: ['them'] }, retiredKey: true, urls: ['a', 'b'] }
const NEW = { pai: { version: '2' }, statusLine: { type: 'command', command: 'ours-2' }, env: { API: '2' }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [SEC, hook('added.ts')] }] }, autoMode: { allow: ['$defaults'], environment: ['$defaults'] }, urls: ['a', 'c'], permissions: { allow: ['Bash'] }, model: 'opus' }
const history = emptyHistory(); addRelease(history, '1', {}, OLD)
const merge = (user: object, base: object | null = null) => mergeSettings(structuredClone(user) as never, NEW, history.settings, base as never)
const mine = hook('/root/mine.sh')

describe('first install over a user\'s own settings', () => {
  const user = { theme: 'dark', permissions: { deny: ['X'] }, statusLine: { type: 'command', command: 'mine' }, env: { API: '1', KEY: 'k' }, hooks: { Stop: [{ hooks: [mine] }], PreToolUse: [{ matcher: 'Bash', hooks: [mine] }] }, autoMode: { allow: ['mine'] } }
  const { settings: s, kept } = merge(user) as { settings: any; kept: string[] }
  test('keeps every user value', () => {
    expect(s.statusLine).toEqual(user.statusLine); expect(s.permissions).toEqual(user.permissions); expect(s.theme).toBe('dark')
    expect(s.env).toEqual({ API: '1', KEY: 'k' }); expect(s.autoMode.allow).toEqual(['mine'])
    expect(s.hooks.Stop).toEqual(user.hooks.Stop); expect(s.hooks.PreToolUse).toContainEqual({ matcher: 'Bash', hooks: [mine] })
  })
  test('adds ours, and never permissions or model', () => { expect(s.hooks.PreToolUse[0].hooks).toEqual(NEW.hooks.PreToolUse[0].hooks); expect(s.model).toBeUndefined(); expect(s.pai.version).toBe('2') })
  test('reports the status line it did not replace', () => expect(kept).toContain('statusLine'))
})

describe('update', () => {
  test('an unedited install ends up equal to the new template', () => {
    const { permissions, model, ...rest } = NEW
    const r = merge(OLD)
    expect(r.settings).toEqual(rest as never); expect(r.kept).toEqual([]); expect(r.hooksNotApplied).toEqual([])
  })
  test('user additions survive next to ours', () => {
    const user: any = structuredClone(OLD)
    user.env.KEY = 'k'; user.hooks.PreToolUse[0].hooks.push(mine); user.hooks.Stop = [{ hooks: [mine] }]; user.autoMode.environment.push('github.com/me'); user.urls.push('mine'); user.statusLine.command = 'mine'
    const s = merge(user).settings as any
    expect(s.env).toEqual({ API: '2', KEY: 'k' }); expect(s.autoMode).toEqual({ allow: ['$defaults'], environment: ['$defaults', 'github.com/me'] })
    expect(s.urls).toEqual(['a', 'c', 'mine']); expect(s.statusLine.command).toBe('mine')
    const all = JSON.stringify(s.hooks)
    expect(all.match(/mine\.sh/g)?.length).toBe(2); expect(all).not.toContain('retired.ts')
    expect(all.match(/SecurityPipeline/g)?.length).toBe(1); expect(all.match(/added\.ts/g)?.length).toBe(1)
  })
  test('a hook the user edited is kept once, and reported', () => {
    const user: any = structuredClone(OLD); user.hooks.PreToolUse[0].hooks[0].timeout = 99
    const r = merge(user), all = JSON.stringify(r.settings.hooks)
    expect(all.match(/SecurityPipeline/g)?.length).toBe(1); expect(all).toContain('99'); expect(r.hooksNotApplied.join()).toContain('you edited it')
  })
  test('a hook or key the user removed after a recorded install stays removed, and is reported', () => {
    const user: any = structuredClone(OLD); user.hooks.PreToolUse[0].hooks.shift(); delete user.statusLine
    const r = merge(user, OLD)
    expect(JSON.stringify(r.settings.hooks)).not.toContain('SecurityPipeline'); expect(r.hooksNotApplied.join()).toContain('you removed it')
    expect(r.settings.statusLine).toBeUndefined(); expect(r.kept).toContain('statusLine (removed by you)')
  })
  test('is idempotent, with user content on every key', () => {
    const user: any = structuredClone(OLD); user.env.KEY = 'k'; user.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [mine] }); user.autoMode.allow.push('mine')
    const once = merge(user).settings
    const h2 = structuredClone(history); addRelease(h2, '2', {}, NEW)
    expect(JSON.stringify(mergeSettings(structuredClone(once), NEW, h2.settings, NEW).settings)).toBe(JSON.stringify(once))
  })
  test('permissions, model and theme are untouched even when they match an old release', () => {
    const h = structuredClone(history); addRelease(h, '0', {}, { permissions: { allow: ['Old'] }, model: 'm', theme: 't' })
    const user = { ...OLD, permissions: { allow: ['Old'] }, model: 'm', theme: 't' }
    const s = mergeSettings(structuredClone(user), NEW, h.settings, null).settings
    expect([s.permissions, s.model, s.theme]).toEqual([{ allow: ['Old'] }, 'm', 't'])
  })
})

describe('a hook the release ships, registered by the user under an extra matcher', () => {
  const copied = () => { const u: any = structuredClone(OLD); u.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [SEC] }, { matcher: 'mcp__mine', hooks: [SEC] }]; return u }
  test('keeps the user group next to ours, and reports nothing', () => {
    const r = merge(copied(), OLD), hooks = r.settings.hooks as any
    expect(hooks.PreToolUse).toEqual([{ matcher: 'Bash', hooks: [SEC, hook('added.ts')] }, { matcher: 'mcp__mine', hooks: [SEC] }])
    expect(r.hooksNotApplied).toEqual([])
  })
  test('survives the next update unchanged', () => {
    const once = merge(copied(), OLD).settings
    const h = structuredClone(history); addRelease(h, '2', {}, NEW)
    expect(JSON.stringify(mergeSettings(structuredClone(once), NEW, h.settings, NEW).settings)).toBe(JSON.stringify(once))
  })
  test('the release still owns its own matchers, once each', () => {
    const template = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [SEC] }, { matcher: 'mcp__mine', hooks: [SEC] }] } }
    const u: any = structuredClone(OLD)
    u.hooks.PreToolUse = [{ matcher: 'Bash', hooks: [SEC] }, { matcher: 'mcp__mine', hooks: [SEC] }, { matcher: 'extra', hooks: [SEC] }]
    const s = mergeSettings(u, template, history.settings, OLD).settings as any
    expect(s.hooks.PreToolUse).toEqual([...template.hooks.PreToolUse, { matcher: 'extra', hooks: [SEC] }])
  })
  test('a hook the release moved to another matcher leaves no stale copy under the old one', () => {
    const before = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [SEC] }] } }
    const after = { hooks: { PreToolUse: [{ matcher: 'Bash|Write', hooks: [SEC] }] } }
    const h = emptyHistory(); addRelease(h, '1', {}, before)
    const s = mergeSettings({ pai: {}, ...structuredClone(before) } as never, after as never, h.settings, before as never).settings as any
    expect(s.hooks.PreToolUse).toEqual(after.hooks.PreToolUse)
  })
  test('is dropped when the release does not ship it in that event', () => {
    const u: any = structuredClone(OLD); u.hooks.PostToolUse = [{ matcher: 'mcp__mine', hooks: [SEC] }]
    expect((merge(u, OLD).settings as any).hooks.PostToolUse).toBeUndefined()
  })
})

describe('consent keys', () => {
  const template = { skipDangerousModePermissionPrompt: true, skipAutoPermissionPrompt: true }
  const merge2 = (user: object, base: object | null = null) => mergeSettings(structuredClone(user) as never, template as never, emptyHistory().settings, base as never).settings
  test('are never seeded from the release', () => expect(merge2({})).toEqual({}))
  test('stay whatever the user set, even against a release that turns them on', () =>
    expect(merge2({ skipDangerousModePermissionPrompt: false, skipAutoPermissionPrompt: true })).toEqual({ skipDangerousModePermissionPrompt: false, skipAutoPermissionPrompt: true }))
  test('are untouched when an earlier release shipped them', () => {
    const h = emptyHistory(); addRelease(h, '0', {}, template)
    expect(mergeSettings({ skipAutoPermissionPrompt: false } as never, template as never, h.settings, null).settings).toEqual({ skipAutoPermissionPrompt: false })
  })
})

test('registeredScripts finds hook scripts under ~/.claude', () =>
  expect([...registeredScripts({ hooks: { A: [{ hooks: [SEC, hook('$HOME/.bun/bin/bun $HOME/.claude/PAI/hooks/X.hook.ts'), mine] }] } })]).toEqual(['hooks/SecurityPipeline.hook.ts', 'PAI/hooks/X.hook.ts']))
