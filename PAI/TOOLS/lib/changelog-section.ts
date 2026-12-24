/**
 * changelog-section.ts — pull one version's section out of a Keep-a-Changelog file.
 *
 * Used by release.ts to publish a GitHub Release whose notes are exactly the
 * CHANGELOG entry that shipped in the repo, so the two can't drift.
 */

/**
 * Body of the `## [<version>]` section: everything after its heading up to the
 * next `## [` heading, with `---` separator lines and surrounding blank lines
 * dropped. Returns null when the version has no section.
 */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split('\n')
  const esc = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const start = lines.findIndex((l) => new RegExp(`^## \\[${esc}\\]`).test(l))
  if (start === -1) return null
  let end = lines.findIndex((l, i) => i > start && /^## \[/.test(l))
  if (end === -1) end = lines.length
  const body = lines.slice(start + 1, end).filter((l) => l.trim() !== '---').join('\n').trim()
  return body || null
}

/** `owner/repo` from a GitHub remote URL (scp-style, ssh://, or https). Null if not GitHub. */
export function githubRepoSlug(remote: string): string | null {
  // URI form (ssh://, https://, …): must start with a URL scheme followed by
  // ://, then optional userinfo, host must be exactly github.com
  // (case-insensitive), optional :port, then exactly two path segments plus an
  // optional .git suffix / trailing slash.
  const uri = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/\s@]+@)?github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remote)
  // scp-style: user@github.com:owner/repo(.git) — no port in this form.
  const scp = /^[^@\s/]+@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(remote)
  const m = uri ?? scp
  return m ? `${m[1]}/${m[2]}` : null
}

/**
 * Why `changelog` can't ship as `version`: no section for it, or notes still waiting
 * under `## [Unreleased]`. Empty when it can. release.ts blocks on any entry, because
 * a missing section publishes a stub GitHub Release (0.13.0 nearly did; 0.13.1 did).
 */
export function changelogProblems(changelog: string, version: string): string[] {
  const problems: string[] = []
  if (!changelogSection(changelog, version)) {
    problems.push(`no "## [${version}]" section with notes — rename [Unreleased] to [${version}] or add one`)
  }
  if (changelogSection(changelog, 'Unreleased')) {
    problems.push('"## [Unreleased]" still has notes — move them under the release they ship in')
  }
  return problems
}
