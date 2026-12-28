/**
 * Strips the principal's private Pulse jobs from the PULSE.toml that ships (release.ts strip()).
 *
 * The text filter keeps comments, so it works on blank-line-separated chunks (a job's comment plus its
 * [[job]] table). Chunks can be wrong: a renamed job isn't recognized, and two jobs with no blank line
 * between them count as one. So the result is parsed and compared with the input, and anything
 * unexpected is returned as a problem, which fails the release's Pulse config gate.
 */

export interface PulseFilterResult { toml: string; dropped: number; problems: string[] }

interface Parsed { names: string[]; byName: Map<string, string>; rest: string }
function parse(toml: string): Parsed {
  const { job = [], ...rest } = Bun.TOML.parse(toml) as { job?: Array<{ name?: unknown }> }
  return { names: job.map(j => String(j.name)), byName: new Map(job.map(j => [String(j.name), JSON.stringify(j)])), rest: JSON.stringify(rest) }
}

/**
 * Limits the nightly review job to the PAI tree. Returns the problems left: any --repo on a review command
 * that still names another tree (a second job, a `;` chain, a form the rewrite didn't recognize).
 */
export function limitNightlyReview(toml: string): { toml: string; limited: boolean; problems: string[] } {
  const isPai = (path: string) => /\/\.claude\/?$/.test(path)
  let limited = false
  const out = toml.replace(/^(command = ")(bun run \.\.\/TOOLS\/NightlyCodeReview\.ts [^"\n]*)(")$/gm, (all, pre: string, cmd: string, post: string) => {
    const runs = cmd.split(' && ').filter(r => /--repo \S*\/\.claude(\s|$)/.test(r))
    if (!runs.length) return all
    limited = true
    return `${pre}${runs.join(' && ')}${post}`
  })
  const review = out.split('\n').filter(l => l.includes('NightlyCodeReview.ts') && !l.trimStart().startsWith('#'))
  const others = review.flatMap(l => [...l.matchAll(/--repo[=\s]+["'\\]*([^\s"'\\;&|]+)/g)].map(m => m[1]!)).filter(p => !isPai(p))
  const problems = others.length ? [`nightly review still names ${others.length} repo(s) outside the PAI tree: the command wasn't recognized`] : []
  return { toml: out, limited, problems }
}

export function stripPrivateJobs(toml: string, privateJobs: string[]): PulseFilterResult {
  const out = toml.split('\n\n').filter(chunk => {
    const name = /^name = "([^"]+)"/m.exec(chunk)?.[1]
    return !(chunk.includes('[[job]]') && name && privateJobs.includes(name))
  }).join('\n\n')

  let was: Parsed, is: Parsed
  try { was = parse(toml); is = parse(out) } catch (e) {
    return { toml: out, dropped: 0, problems: [`PULSE.toml could not be parsed, so its jobs were not checked: ${e}`] }
  }

  const before = was.names, after = is.names
  const problems: string[] = []
  // A blank line inside a private job leaves its later keys behind, where they join whatever comes before.
  for (const [name, job] of is.byName) if (was.byName.get(name) !== job) problems.push(`job "${name}" changed while stripping: a private job near it has a blank line inside`)
  if (is.rest !== was.rest) problems.push('settings outside the jobs changed while stripping: a private job has a blank line inside')
  for (const job of privateJobs) {
    if (!before.includes(job)) problems.push(`private job "${job}" not found: if it was renamed it is shipping; update PRIVATE_PULSE_JOBS`)
    else if (after.includes(job)) problems.push(`private job "${job}" was not removed: separate it from its neighbors with blank lines`)
    else if (out.includes(job)) problems.push(`private job "${job}" was removed but its name still appears elsewhere in the file`)
  }
  for (const job of before) {
    if (!privateJobs.includes(job) && !after.includes(job)) problems.push(`public job "${job}" was removed along with a private one: separate them with a blank line`)
  }
  return { toml: out, dropped: before.length - after.length, problems }
}
