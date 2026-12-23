/**
 * auto-mode-policy.ts — the `autoMode` block secunit ships, and the check that holds a release to it.
 *
 * Claude Code's auto mode classifier reads `autoMode` as its trust boundary. A custom list REPLACES
 * the built-in one unless it contains the literal "$defaults", so a list without it silently drops
 * the default definitions of sensitive data and external destinations. Releases through v0.12.1
 * copied the maintainer's own block: no "$defaults", blanket trust for curl and git, and a third
 * party's GitHub account as trusted source control. install.sh removes those entries on upgrade.
 */

export interface AutoMode { allow: string[]; environment: string[] }

/** Defaults only: what counts as trusted is the installing user's decision, never the maintainer's. */
export const SHIPPED_AUTO_MODE: AutoMode = { allow: ['$defaults'], environment: ['$defaults'] }

/** Problems with a staged settings.json's autoMode; empty means it is exactly what we intend to ship. */
export function autoModeProblems(settings: unknown): string[] {
  const block = (settings as { autoMode?: unknown } | null)?.autoMode
  if (typeof block !== 'object' || block === null || Array.isArray(block)) return ['autoMode is missing or not an object']
  const problems: string[] = []
  const lists = block as Record<string, unknown>
  for (const key of ['allow', 'environment'] as const) {
    const list = lists[key]
    if (!Array.isArray(list)) { problems.push(`autoMode.${key} is missing or not a list`); continue }
    if (!list.includes('$defaults')) problems.push(`autoMode.${key} lacks "$defaults", which drops Claude Code's built-in rules`)
    for (const entry of list) {
      if (!SHIPPED_AUTO_MODE[key].includes(entry)) problems.push(`autoMode.${key} has an unreviewed entry: ${JSON.stringify(entry).slice(0, 100)}`)
    }
  }
  for (const key of Object.keys(lists)) {
    if (!(key in SHIPPED_AUTO_MODE)) problems.push(`autoMode.${key} is not part of the shipped block`)
  }
  return problems
}
