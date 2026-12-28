import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import { describeFailure, exitLabels, ScriptExitError } from "./ExitLabels"
import { buildDigest, failingFromState } from "./MorningDigest"

// 2026-12-15: the digest showed the workload canary's agy outage (exit 4) as "(error)", same as a regression (exit 1).
// spawnScript and loadConfig live in lib.ts, which bun test can't load (smol-toml comes from auto-install):
// the PULSE.toml parse below goes through Bun.TOML instead.
describe("exit labels", () => {
  test("describeFailure: label and code, code alone, or error", () => {
    const labels = { "1": "regression", "4": "outage" }
    expect(describeFailure(new ScriptExitError(4, ""), labels)).toBe("outage, exit 4")
    expect(describeFailure(new ScriptExitError(1, ""), labels)).toBe("regression, exit 1")
    expect(describeFailure(new ScriptExitError(2, ""), labels)).toBe("exit 2")
    expect(describeFailure(new ScriptExitError(4, ""))).toBe("exit 4")
    expect(describeFailure(new Error("claude exited 1"), labels)).toBe("error")
    expect(String(new ScriptExitError(4, "boom"))).toBe("Error: Script exited 4: boom")
  })
  test("exitLabels keeps numeric keys with string labels only", () => {
    expect(exitLabels({ "4": "outage", x: "no", "1": 7 })).toEqual({ "4": "outage" })
    expect(exitLabels(undefined)).toBeUndefined()
    expect(exitLabels({ x: "no" })).toBeUndefined()
  })
  test("the real PULSE.toml gives the canary, and only the canary, its labels", () => {
    const parsed = Bun.TOML.parse(readFileSync(join(import.meta.dir, "PULSE.toml"), "utf-8")) as { job: Array<Record<string, unknown>> }
    const labelled = parsed.job.filter((j) => exitLabels(j.exit_labels)).map((j) => [j.name, exitLabels(j.exit_labels)])
    expect(labelled).toEqual([["workload-bench-flash-canary", { "1": "regression", "2": "crash", "3": "write fence", "4": "outage" }]])
  })
})

describe("digest", () => {
  test("shows the kind of failure, and falls back to lastResult for old state", () => {
    const jobs = failingFromState({ jobs: {
      canary: { consecutiveFailures: 2, lastResult: "error", lastFailure: "outage, exit 4" },
      old: { consecutiveFailures: 1, lastResult: "error" },
      off: { consecutiveFailures: 5, lastResult: "error" },
      fine: { consecutiveFailures: 0, lastResult: "ok" },
    } }, new Set(["canary", "old", "fine"]))
    expect(jobs).toEqual([{ name: "canary", failures: 2, lastResult: "outage, exit 4", lastRun: null }, { name: "old", failures: 1, lastResult: "error", lastRun: null }])
    const md = buildDigest({ now: Date.parse("2026-12-15T12:00:00Z"), timeZone: "America/Chicago", alerts: [], failingJobs: jobs, reviewFailed: [], reviewOpen: 0,
      reviewByStatus: {}, diskPct: 50, docDrift: 0, results: [], due: [], nightWatch: { mode: "quiet", bullets: [], factsChecked: 1 }, nudge: null, nightLane: null }).markdown
    expect(md).toContain("- canary: 2 consecutive (outage, exit 4)")
    expect(md).toContain("- old: 1 consecutive (error)")
  })
})
