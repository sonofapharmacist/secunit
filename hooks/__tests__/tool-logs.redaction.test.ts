// The tool loggers must never write a raw credential to MEMORY/OBSERVABILITY.
// Found 2026-12-24: four live keys sat in tool-activity.jsonl, confirmed live by the weekly
// secret scan for months. Runs the real hooks against a throwaway HOME.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const HOOKS = join(import.meta.dir, '..');
const home = mkdtempSync(join(tmpdir(), 'redact-'));
mkdirSync(join(home, '.claude', 'PAI', 'MEMORY', 'OBSERVABILITY'), { recursive: true });
afterAll(() => rmSync(home, { recursive: true, force: true }));

// Built at runtime so the fixture isn't itself a secret-shaped string.
const key = 'gsk' + '_' + 'Ab3'.repeat(17);

function run(hook: string, payload: unknown): string {
  const p = Bun.spawnSync(['bun', join(HOOKS, hook)], {
    stdin: Buffer.from(JSON.stringify(payload)), stdout: 'pipe', stderr: 'pipe', cwd: home,
    env: { PATH: process.env.PATH!, HOME: home, PAI_DIR: join(home, '.claude', 'PAI') },
  });
  const err = p.stderr.toString();
  expect(err).not.toContain(key);
  expect(p.exitCode).toBe(0);
  const dir = join(home, '.claude', 'PAI', 'MEMORY', 'OBSERVABILITY');
  return readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => readFileSync(join(dir, f), 'utf-8')).join('');
}

test('ToolActivityTracker masks keys in commands, output, edits and content', () => {
  let log = run('ToolActivityTracker.hook.ts', { session_id: '', tool_name: 'Bash', tool_input: { command: `cat <<E\n${key}\nE` }, tool_response: { stdout: `got ${key}`, stderr: key } });
  log = run('ToolActivityTracker.hook.ts', { session_id: '', tool_name: 'Edit', tool_input: { file_path: '/x', old_string: key, new_string: `k ${key}` } });
  log = run('ToolActivityTracker.hook.ts', { session_id: '', tool_name: 'Write', tool_input: { file_path: '/x', content: `${'y'.repeat(470)} ${key}` } });
  expect(log.trim().split('\n').length).toBe(3);
  expect(log).toContain('[REDACTED]');
  expect(log).not.toContain(key.slice(0, 20));
});

test('ToolFailureTracker masks keys in the error and the input', () => {
  const log = run('ToolFailureTracker.hook.ts', { session_id: '', tool_name: 'Bash', tool_input: { command: `x ${key}` }, error: `bad key ${key}` });
  expect(log).toContain('tool_failure');
  expect(log).not.toContain(key.slice(0, 20));
});
