import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { syncStatusLine } from '../lib/sync-status';

const NOW = Date.parse('2026-12-23T12:00:00Z');
function line(body: string | null): string | null {
  const dir = mkdtempSync(join(tmpdir(), 'sync-status-'));
  mkdirSync(join(dir, 'MEMORY/STATE'), { recursive: true });
  if (body !== null) writeFileSync(join(dir, 'MEMORY/STATE/sync-status.json'), body);
  return syncStatusLine(dir, NOW);
}

test('quiet when never run or recently synced', () => {
  expect(line(null)).toBeNull();
  expect(line('{"ok":true,"at":"2026-12-23T02:00:00Z"}')).toBeNull();
});
test('speaks up when failed, overdue or unreadable', () => {
  expect(line('{"ok":false,"at":"T0","reason":"rebase conflict: a.md"}')).toContain('rebase conflict: a.md');
  expect(line('{"ok":true,"at":"2026-12-20T02:00:00Z"}')).toContain('last synced');
  expect(line('nope')).toContain('unreadable');
});
