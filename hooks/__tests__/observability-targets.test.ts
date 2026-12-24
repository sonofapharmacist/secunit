// Tool events carry commands and output, so by default they stay on this machine. The inherited
// Cloudflare KV sender (removed 2026-12-24) was live code held back only by missing credentials.
import { expect, test } from 'bun:test';
import { readFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(import.meta.dir, '..', '..');

test('every configured observability target is local', () => {
  const s = JSON.parse(readFileSync(join(ROOT, 'settings.json'), 'utf-8'));
  expect(s.observability.targets.length).toBeGreaterThan(0);
  for (const t of s.observability.targets) {
    expect(t.type).toBe('http');
    expect(['localhost', '127.0.0.1']).toContain(new URL(t.url).hostname);
  }
});

test('the transport has no hardcoded outside host', () => {
  const src = readFileSync(join(ROOT, 'hooks', 'lib', 'observability-transport.ts'), 'utf-8');
  expect(src.match(/https?:\/\/(?!localhost|127\.0\.0\.1)[\w.-]+/g)).toBeNull();
});
