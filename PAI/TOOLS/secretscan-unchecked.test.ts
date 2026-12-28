import { describe, expect, test } from 'bun:test';
import { leakSummary, uncheckedSummary } from './SecretScan';

type Finding = Parameters<typeof uncheckedSummary>[0][number];

const finding = (over: Partial<Finding> = {}, file = '/home/u/proj/config.ts'): Finding => ({
  SourceMetadata: { Data: { Filesystem: { file, line: 1 } } },
  DetectorType: '8', DetectorName: 'Github', DecoderName: 'PLAIN',
  Verified: false, VerificationError: 'i/o timeout',
  Raw: 'opaque-value', RawV2: '', Redacted: '', ExtraData: null, ...over,
});

describe('uncheckedSummary', () => {
  test('a provider key whose check failed is reported, and not as live', () => {
    expect(uncheckedSummary([finding()])).toEqual(['Github: 1 unchecked key(s) in 1 file(s), e.g. /home/u/proj/config.ts']);
    expect(leakSummary([finding()])).toEqual([]);
  });

  test('keys that were checked are left out', () => {
    expect(uncheckedSummary([finding({ VerificationError: undefined }), finding({ Verified: true })])).toEqual([]);
  });

  test('credential files are left out', () => {
    expect(uncheckedSummary([finding({}, '/home/u/proj/.env')])).toEqual([]);
  });

  test('credentials that name their own host are left out', () => {
    expect(uncheckedSummary([finding({ DetectorName: 'Postgres', Raw: 'postgresql://db.example.com/x' })])).toEqual([]);
  });

  // Built at runtime so no key-shaped literal sits in this file.
  const hex = 'ab12'.repeat(16), glpat = 'glpat-' + 'Zq7'.repeat(7);
  const unlikely: [string, Finding][] = [
    ['a GitLab match without glpat-', finding({ DetectorName: 'Gitlab', Raw: 'gitlab-' + 'webhook-setup' })],
    ['a lockfile hash', finding({ DetectorName: 'SentryToken', Raw: hex }, '/home/u/proj/uv.lock')],
    ['a match in a .pyc file', finding({}, '/home/u/proj/__pycache__/t.cpython-313.pyc')],
  ];
  for (const [name, f] of unlikely) {
    test(`${name} is left out, but still alerts if live`, () => {
      expect(uncheckedSummary([f])).toEqual([]);
      expect(leakSummary([{ ...f, Verified: true, VerificationError: undefined }])).toHaveLength(1);
    });
  }

  test('the near misses are still reported', () => {
    expect(uncheckedSummary([finding({ DetectorName: 'Gitlab', Raw: glpat })])).toHaveLength(1);
    expect(uncheckedSummary([finding({ Raw: hex })])).toHaveLength(1);
    expect(uncheckedSummary([finding({}, '/home/u/proj/uv.lock')])).toHaveLength(1);
    expect(uncheckedSummary([finding({}, '/home/u/proj/t.py')])).toHaveLength(1);
  });

  test('neither the key nor the error text is printed', () => {
    const out = uncheckedSummary([finding({ VerificationError: 'bad key opaque-value' })]).join();
    expect(out).not.toContain('opaque-value');
    expect(out).not.toContain('bad key');
  });
});
