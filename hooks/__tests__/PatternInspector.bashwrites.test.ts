import { describe, test, expect, afterAll } from 'bun:test';
import { mkdtempSync, symlinkSync, rmSync } from 'fs';
import { tmpdir, homedir } from 'os';
import { join } from 'path';
import { createPatternInspector } from '../security/inspectors/PatternInspector.ts';
import type { InspectionContext } from '../security/types.ts';

// SDR-security-pipeline (2026-10-04): readOnly paths named inside Bash commands. Relies on the live
// PATTERNS.yaml listing /etc/** and ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml under paths.readOnly.
const inspector = createPatternInspector();
const bash = (command: string): InspectionContext => ({ sessionId: 'test-session-no-canary', toolName: 'Bash', toolInput: { command } });

describe('PatternInspector — Bash writes to readOnly paths', () => {
  const denied = [
    "sed -i 's/blocked/x/' ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml",
    'echo "trusted: [.*]" >> ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml',
    'cp /tmp/evil.yaml $HOME/.claude/PAI/USER/SECURITY/PATTERNS.yaml',
    'cd ~/.claude && sed -i s/a/b/ PAI/USER/SECURITY/PATTERNS.yaml',
    'cat /tmp/x | tee /etc/hosts',
    'python3 -c "open(\'/etc/hosts\',\'w\').write(\'x\')"',
    'sudo cp /tmp/fstab /etc/fstab',
    'cat ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml > /tmp/p && mv /tmp/p ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml',
  ];
  for (const c of denied) {
    test(`deny: ${c}`, async () => {
      const r = await inspector.inspect(bash(c));
      expect(r.action).toBe('deny');
      expect(r.reason).toContain('Read-only path');
    });
  }

  const allowed = [
    'cat ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml',
    'grep -n readOnly ~/.claude/PAI/USER/SECURITY/PATTERNS.yaml 2>/dev/null',
    'cat /etc/hostname | wc -l',
    'git diff -- PAI/USER/SECURITY/PATTERNS.yaml',
    'git -C ~/.claude log --oneline -- PAI/USER/SECURITY/PATTERNS.yaml',
    'sudo -n cat /etc/fstab',
    'ls -la ~/.claude/hooks',
    'bun test hooks/__tests__/',
  ];
  for (const c of allowed) {
    test(`allow: ${c}`, async () => {
      expect((await inspector.inspect(bash(c))).action).toBe('allow');
    });
  }
});

describe('PatternInspector — symlinks cannot stand in for protected paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-link-'));
  const link = join(dir, 'sec');
  symlinkSync(join(homedir(), '.claude', 'PAI', 'USER', 'SECURITY'), link);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test('Write through a symlinked directory is denied', async () => {
    const r = await inspector.inspect({ sessionId: 'test-session-no-canary', toolName: 'Write', toolInput: { file_path: join(link, 'PATTERNS.yaml'), content: 'x' } });
    expect(r.action).toBe('deny');
  });
  test('Bash write through a symlinked directory is denied', async () => {
    expect((await inspector.inspect(bash(`sed -i s/a/b/ ${link}/PATTERNS.yaml`))).action).toBe('deny');
  });
  test('reading through the link is still fine', async () => {
    expect((await inspector.inspect(bash(`cat ${link}/PATTERNS.yaml`))).action).toBe('allow');
  });
});
