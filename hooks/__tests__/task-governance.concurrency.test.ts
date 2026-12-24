/**
 * TaskGovernance's per-session counter must not lose increments when tasks are created in
 * parallel. The old read-modify-write JSON counter gave 16 for 20 parallel creates (2026-12-24).
 */
import { afterAll, expect, test } from 'bun:test'
import { spawnSync } from 'child_process'
import { existsSync, rmSync, statSync } from 'fs'
import { join } from 'path'

const HOOK = join(import.meta.dir, '..', 'TaskGovernance.hook.ts')
const PAYLOAD = JSON.stringify({ session_id: 'conc-test', hook_event_name: 'TaskCreated', task_id: 't', task_subject: 's', task_description: 'a meaningful task description' })

// One bash parent spawns every hook, as Claude Code does, so they share a counter file.
// The parent prints its own pid so we can find and remove that file. PAI_SECURITY_LOG_DIR
// is set by the test preload, but the audit log goes to PAI_DIR, so point it at /tmp.
function parallel(n: number): { pid: string; exits: number[] } {
  // `hook < file &` keeps this bash as every hook's parent; a `( … ) &` subshell would not.
  const script = `p=$(mktemp); printf '%s' "$PAYLOAD" > "$p"; echo $$; pids=(); for i in $(seq 1 ${n}); do ${HOOK} < "$p" >/dev/null 2>&1 & pids+=($!); done; for x in "\${pids[@]}"; do wait "$x"; echo $?; done; rm -f "$p"`
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf-8', stdio: 'pipe', timeout: 60_000, env: { ...process.env, PAYLOAD, PAI_DIR: '/tmp/task-gov-test-pai' } })
  const [pid, ...codes] = r.stdout.trim().split('\n')
  return { pid, exits: codes.map(Number) }
}

const files: string[] = []
const counter = (pid: string) => join('/tmp', `pai-task-governance-${process.getuid?.() ?? 'u'}-${pid}.count`)
afterAll(() => { for (const f of files) rmSync(f, { force: true }); rmSync('/tmp/task-gov-test-pai', { recursive: true, force: true }) })

test('20 parallel creates count exactly 20, all allowed', () => {
  const { pid, exits } = parallel(20)
  files.push(counter(pid))
  expect(existsSync(counter(pid))).toBe(true)
  expect(statSync(counter(pid)).size).toBe(20)
  expect(exits.filter((c) => c === 0).length).toBe(20)
}, 60_000)

test('60 parallel creates: exactly 50 allowed, 10 blocked', () => {
  const { pid, exits } = parallel(60)
  files.push(counter(pid))
  expect(exits.filter((c) => c === 0).length).toBe(50)
  expect(exits.filter((c) => c === 2).length).toBe(10)
}, 60_000)
