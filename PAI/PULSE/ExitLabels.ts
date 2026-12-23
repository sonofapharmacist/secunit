/**
 * What a failed script job's exit code means, for the morning digest. A job declares
 * `exit_labels = { 1 = "regression", 4 = "outage" }` in PULSE.toml; a failure then reads
 * "outage, exit 4" instead of "error". No imports, so bun test can load it (lib.ts needs auto-install).
 */

export function exitLabels(v: unknown): Record<string, string> | undefined {
  if (!v || typeof v !== "object") return undefined
  const out = Object.fromEntries(Object.entries(v).filter(([k, l]) => /^\d+$/.test(k) && typeof l === "string")) as Record<string, string>
  return Object.keys(out).length ? out : undefined
}

/** A script that ran and exited non-zero, so the code can be labelled. */
export class ScriptExitError extends Error {
  constructor(readonly exitCode: number, stderr: string) {
    super(`Script exited ${exitCode}: ${stderr.slice(0, 200)}`)
  }
}

/** The digest's description of a failure: "outage, exit 4", "exit 2", or "error" when there was no exit code. */
export function describeFailure(err: unknown, labels?: Record<string, string>): string {
  if (!(err instanceof ScriptExitError)) return "error"
  const label = labels?.[String(err.exitCode)]
  return label ? `${label}, exit ${err.exitCode}` : `exit ${err.exitCode}`
}

