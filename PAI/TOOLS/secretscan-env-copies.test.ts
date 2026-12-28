import { describe, expect, test } from 'bun:test';
import { leakSummary } from './SecretScan';

type Finding = Parameters<typeof leakSummary>[0][number];

function finding(
  file: string,
  opts: { verified?: boolean; detector?: string; raw?: string } = {},
): Finding {
  return {
    SourceMetadata: { Data: { Filesystem: { file, line: 12 } } },
    DetectorType: 'api-key',
    DetectorName: opts.detector ?? 'OpenAI',
    DecoderName: '',
    Verified: opts.verified ?? true,
    Raw: opts.raw ?? 'sk-live-abcdef',
    RawV2: '',
    Redacted: 'sk-l****f',
    ExtraData: null,
  };
}

const ENV_COPIES = [
  'example',
  'sample',
  'template',
  'dist',
  'bak',
  'old',
  'orig',
  'backup',
] as const;

describe('verified findings in .env copies are reported', () => {
  for (const suffix of ENV_COPIES) {
    test(`.env.${suffix} is not treated as a credential file`, () => {
      expect(leakSummary([finding(`/home/u/proj/.env.${suffix}`)])).toEqual([
        `OpenAI: 1 live key(s) in 1 file(s), e.g. /home/u/proj/.env.${suffix}`,
      ]);
    });
  }

  test('relative and nested paths work too', () => {
    const leaks = leakSummary([
      finding('.env.example'),
      finding('a/b/c/.env.bak'),
      finding('/etc/app/conf.d/.env.old'),
    ]);
    expect(leaks).toEqual([
      'OpenAI: 1 live key(s) in 3 file(s), e.g. .env.example',
    ]);
  });

  test('a longer suffix is not exempted', () => {
    expect(leakSummary([finding('/home/u/proj/.env.example.local')])).toEqual([
      'OpenAI: 1 live key(s) in 1 file(s), e.g. /home/u/proj/.env.example.local',
    ]);
  });
});

describe('behaviour that must stay the same', () => {
  const credentialFiles = [
    '/home/u/proj/.env',
    '/home/u/proj/.env.local',
    '/home/u/proj/.env.production',
    'relative/.env.local',
    '/home/u/.config/auth.json',
    '/home/u/.netrc',
    'etc/.netrc',
  ];

  test('verified findings in real credential files are still skipped', () => {
    expect(leakSummary(credentialFiles.map(file => finding(file)))).toEqual([]);
  });

  test('unverified findings are still skipped, even in a copy file', () => {
    expect(
      leakSummary([
        finding('/home/u/proj/.env.example', { verified: false }),
        finding('/home/u/proj/.env', { verified: false }),
      ]),
    ).toEqual([]);
  });

  test('output line format is unchanged', () => {
    expect(
      leakSummary([
        finding('/home/u/proj/.env.example', { detector: 'OpenAI', raw: 'sk-a' }),
        finding('/home/u/proj/.env.sample', { detector: 'OpenAI', raw: 'sk-b' }),
        finding('/home/u/proj/src/config.ts', { detector: 'GitHub', raw: 'gh_x' }),
      ]),
    ).toEqual([
      'OpenAI: 2 live key(s) in 2 file(s), e.g. /home/u/proj/.env.example',
      'GitHub: 1 live key(s) in 1 file(s), e.g. /home/u/proj/src/config.ts',
    ]);
  });
});