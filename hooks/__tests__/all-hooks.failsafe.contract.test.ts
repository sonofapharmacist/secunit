/**
 * Every registered hook survives bad input — the registry-driven half of the
 * fail-closed rule (CLAUDE.md "Security gate hooks fail closed on error").
 *
 * security-hooks.contract.test.ts pins the exact contract for each security gate.
 * This file covers what that can't: every command hook in settings.json, including
 * ones added later, fed empty, malformed, `{}` and wrong-typed stdin. A hook must
 *   - not exit 2 (that BLOCKS in PreToolUse / UserPromptSubmit / TaskCreated), unless
 *     it is a quality gate listed in INTENDED_BLOCK for that probe;
 *   - not print a stack trace to stdout (UserPromptSubmit / SessionStart stdout
 *     becomes model context);
 *   - finish inside its registered timeout.
 *
 * Hooks have real side effects (notify, KV sync, canary rotation), so each probe
 * runs inside bwrap: no network, ~/.claude as a throwaway overlay, tmpfs /tmp.
 * Without bwrap the sweep is skipped, not run unsafely.
 * Found by the 2026-12-24 sweep (ISA 20260726-harness-verification-gaps ISC-10).
 */
import { describe, test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const HOME = process.env.HOME ?? ''
const CLAUDE = join(HOME, '.claude')
const SETTINGS = join(CLAUDE, 'settings.json')
const HAS_BWRAP = spawnSync('bwrap', ['--version'], { stdio: 'pipe' }).status === 0 && existsSync(SETTINGS)

/** Quality gates that block on purpose when the payload lacks what they check. */
const INTENDED_BLOCK: Record<string, string[]> = {
  'TaskGovernance.hook.ts': ['empty-object', 'wrong-types'], // description under 10 chars
}

type Reg = { event: string; command: string; timeout: number; name: string }
function registered(): Reg[] {
  const s = JSON.parse(readFileSync(SETTINGS, 'utf-8'))
  const seen = new Map<string, Reg>()
  for (const [event, groups] of Object.entries<any>(s.hooks ?? {}))
    for (const g of groups) for (const h of g.hooks ?? []) {
      if (h.type !== 'command') continue
      const command = String(h.command).replaceAll('$HOME', HOME)
      const key = `${event}\t${command}`
      if (!seen.has(key)) seen.set(key, { event, command, timeout: h.timeout ?? 60, name: command.split('/').pop()! })
    }
  return [...seen.values()]
}

const PROBES: Record<string, string> = {
  'empty': '',
  'malformed': '{"session_id": "probe", not json',
  'empty-object': '{}',
  'wrong-types': JSON.stringify({ session_id: null, tool_name: 123, tool_input: 'x', prompt: { x: 1 } }),
}

function sandboxed(command: string, input: string, timeoutS: number) {
  const r = spawnSync('bwrap', [
    '--dev-bind', '/', '/', '--unshare-net',
    '--overlay-src', CLAUDE, '--tmp-overlay', CLAUDE,
    '--tmpfs', '/tmp', '--tmpfs', join(HOME, '.cache'),
    'bash', '-c', command,
  ], { input, encoding: 'utf-8', stdio: 'pipe', timeout: (timeoutS + 5) * 1000 })
  return { status: r.status, signal: r.signal, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
}

const STACK = /\n\s+at \S+.*:\d+:\d+|^\s*(TypeError|ReferenceError|SyntaxError):/m

describe.skipIf(!HAS_BWRAP)('every registered command hook survives bad stdin (bwrap-isolated)', () => {
  for (const reg of HAS_BWRAP ? registered() : []) {
    for (const [probe, input] of Object.entries(PROBES)) {
      test(`${reg.event} ${reg.name} — ${probe}`, () => {
        const r = sandboxed(reg.command, input, reg.timeout)
        expect(r.signal, `timed out past ${reg.timeout}s`).toBeNull()
        if (!(INTENDED_BLOCK[reg.name] ?? []).includes(probe)) expect(r.status, r.stderr.slice(-300)).not.toBe(2)
        expect(STACK.test(r.stdout), `stack trace on stdout: ${r.stdout.slice(0, 200)}`).toBe(false)
      }, (reg.timeout + 10) * 1000)
    }
  }
})

describe.skipIf(!HAS_BWRAP)('gate-specific shapes not covered by security-hooks.contract', () => {
  const pipeline = `${CLAUDE}/hooks/SecurityPipeline.hook.ts`
  test('SecurityPipeline: {} → ask (not silent allow)', () => {
    const r = sandboxed(pipeline, '{}', 10)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('ask')
  })
  test('SecurityPipeline: wrong-typed tool_name → ask (not silent allow)', () => {
    const r = sandboxed(pipeline, JSON.stringify({ session_id: 's', tool_name: 123, tool_input: 'x' }), 10)
    expect(r.status).toBe(0)
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('ask')
  })
  test('TaskGovernance: malformed stdin → exit 0, no stack trace', () => {
    const r = sandboxed(`${CLAUDE}/hooks/TaskGovernance.hook.ts`, '{not json', 10)
    expect(r.status).toBe(0)
    expect(STACK.test(r.stdout + r.stderr)).toBe(false)
  })
  // PromptGuard is readOnly in PATTERNS.yaml; fix proposed to GP. Claude Code always
  // sends a string prompt, so this is low severity, but content present-but-invalid
  // should warn per the fail-closed rule.
  test.todo('PromptGuard: non-string prompt → additionalContext warning')
})
