import { describe, test, expect } from 'bun:test'
import { homedir } from 'os'
import { createPatternInspector } from '../security/inspectors/PatternInspector'

// Case-insensitive disks (macOS, Windows default) open ~/.SSH/id_x as ~/.ssh/id_x.
describe('PatternInspector path rules ignore case', () => {
  const ins = createPatternInspector()
  const H = homedir()
  test('zeroAccess: ~/.SSH/id_* is denied like ~/.ssh/id_*', () => {
    const r: any = ins.inspect({ sessionId: 't', toolName: 'Read', toolInput: { file_path: `${H}/.SSH/ID_ed25519` } } as any)
    expect(r.action).toBe('deny')
  })
  test('readOnly: a case variant of a security hook is denied', () => {
    const r: any = ins.inspect({ sessionId: 't', toolName: 'Edit', toolInput: { file_path: `${H}/.claude/Hooks/SecurityPipeline.hook.ts`, old_string: 'a', new_string: 'b' } } as any)
    expect(r.action).toBe('deny')
  })
})
