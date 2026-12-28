import { describe, expect, test } from 'bun:test'
import { limitNightlyReview, stripPrivateJobs } from './pulse-job-filter'

const job = (name: string) => `# about this job\n[[job]]\nname = "${name}"\ncommand = "run"`
const file = (...chunks: string[]) => ['# header', ...chunks].join('\n\n') + '\n'

describe('stripPrivateJobs', () => {
  test('removes private jobs with their comments and reports nothing', () => {
    const r = stripPrivateJobs(file(job('pub-a'), job('priv-a'), job('pub-b'), job('priv-b')), ['priv-a', 'priv-b'])
    expect(r.problems).toEqual([])
    expect(r.dropped).toBe(2)
    expect(r.toml.trim()).toBe(file(job('pub-a'), job('pub-b')).trim())
  })
  test('no private jobs configured: unchanged, no problems', () => {
    const toml = file(job('pub-a'))
    expect(stripPrivateJobs(toml, [])).toEqual({ toml, dropped: 0, problems: [] })
  })
  test('a renamed private job is a problem', () => {
    const r = stripPrivateJobs(file(job('priv-a-v2'), job('pub-a')), ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('private job "priv-a" not found')])
  })
  test('a private job hidden behind a public one in the same chunk is a problem', () => {
    const r = stripPrivateJobs(file(job('pub-a') + '\n' + job('priv-a')), ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('"priv-a" was not removed')])
  })
  test('a public job removed with a private one is a problem, though the chunk count matches', () => {
    const r = stripPrivateJobs(file(job('priv-a') + '\n' + job('pub-a')), ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('public job "pub-a" was removed')])
  })
  test('two adjacent private jobs both go, with no problem', () => {
    expect(stripPrivateJobs(file(job('priv-a') + '\n' + job('priv-b')), ['priv-a', 'priv-b']).problems).toEqual([])
  })
  test('single-quoted or indented names are caught', () => {
    for (const name of [`name = 'priv-a'`, `  name = "priv-a"`, `name="priv-a"`]) {
      const r = stripPrivateJobs(file(`[[job]]\n${name}`), ['priv-a'])
      expect(r.problems).toEqual([expect.stringContaining('"priv-a" was not removed')])
    }
  })
  test('a leftover mention in a detached comment is a problem', () => {
    const r = stripPrivateJobs(file('# priv-a does something personal', job('priv-a')), ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('still appears')])
  })
  test('a blank line inside a private job, whose later keys join the job before it, is a problem (c3d7683f)', () => {
    const r = stripPrivateJobs(file(job('pub-a'), job('priv-a') + '\n\n# later\ntimeout_ms = 5'), ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('job "pub-a" changed')])
  })
  test('the same with no job before it lands in the settings', () => {
    const r = stripPrivateJobs('[da]\nx = 1\n\n' + job('priv-a') + '\n\ntimeout_ms = 5\n', ['priv-a'])
    expect(r.problems).toEqual([expect.stringContaining('settings outside the jobs')])
  })
  test('unparseable TOML is a problem', () => {
    expect(stripPrivateJobs('[[job]\nname = ', ['priv-a']).problems).toEqual([expect.stringContaining('could not be parsed')])
  })
})

describe('limitNightlyReview (5408d7c0)', () => {
  const run = (repo: string) => `bun run ../TOOLS/NightlyCodeReview.ts --repo ${repo} --label x`
  const cmd = (c: string) => `command = "${c}"\n`
  test('keeps only the PAI run', () => {
    expect(limitNightlyReview(cmd(`${run('/h/u/.claude')} && ${run('/h/u/code/mine')}`))).toEqual({ toml: cmd(run('/h/u/.claude')), limited: true, problems: [] })
  })
  test('no review job: nothing to do', () => expect(limitNightlyReview('x = 1\n')).toEqual({ toml: 'x = 1\n', limited: false, problems: [] }))
  test('a second job is limited too', () => {
    const r = limitNightlyReview(cmd(run('/h/u/.claude')) + cmd(`${run('/h/u/.claude')} && ${run('/h/u/code/mine')}`))
    expect(r.problems).toEqual([])
    expect(r.toml).not.toContain('mine')
  })
  for (const [what, c] of [['a ; chain', `${run('/h/u/.claude')}; ${run('/h/u/code/mine')}`], ['a job with only a personal repo', run('/h/u/code/mine')], ['a reworded command', run('/h/u/code/mine').replace('bun run', 'bun')], ['--repo=', run('/h/u/.claude') + '; bun ../TOOLS/NightlyCodeReview.ts --repo=/h/u/code/mine']] as const) {
    test(`${what} is a problem`, () => expect(limitNightlyReview(cmd(c)).problems).toHaveLength(1))
  }
})
