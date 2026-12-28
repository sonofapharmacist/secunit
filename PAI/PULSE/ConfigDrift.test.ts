import { describe, expect, test } from "bun:test"
import { DRIFT_GRACE_MS, driftAlert, type DriftCheck } from "./ConfigDrift"
import { buildDigest, failingFromState } from "./MorningDigest"

const NOW = Date.parse("2026-12-26T13:02:00Z")
const check = (over: Partial<DriftCheck>): DriftCheck =>
  ({ loaded: "a", current: "b", mtimeMs: NOW - DRIFT_GRACE_MS, warned: null, now: NOW, platform: "linux", ...over })

describe("driftAlert", () => {
  test("a settled edit warns, with this platform's restart command", () => {
    expect(driftAlert(check({}))).toMatchObject({ severity: "P1", source: "pulse-config-drift" })
    expect(driftAlert(check({}))!.message).toContain("systemctl --user restart pai-pulse")
    expect(driftAlert(check({ platform: "darwin" }))!.message).toContain("manage.sh restart")
  })
  test("silent for the same contents, a fresh edit, and an edit already warned about", () => {
    expect(driftAlert(check({ current: "a" }))).toBeNull()
    expect(driftAlert(check({ mtimeMs: NOW - DRIFT_GRACE_MS + 1 }))).toBeNull()
    expect(driftAlert(check({ warned: "b" }))).toBeNull()
  })
  test("a second, different edit warns again; reverting to the loaded config doesn't", () => {
    expect(driftAlert(check({ warned: "b", current: "c" }))).not.toBeNull()
    expect(driftAlert(check({ warned: "b", current: "a" }))).toBeNull()
  })
})

describe("digest failing jobs carry their last run", () => {
  test("dated in the digest's time zone, with the age once it's a day old", () => {
    const failingJobs = failingFromState({ jobs: {
      canary: { consecutiveFailures: 3, lastRun: 1797757234988, lastFailure: "crash, exit 2" },
      recent: { consecutiveFailures: 1, lastRun: NOW - 3_600_000, lastResult: "error" },
      undated: { consecutiveFailures: 1, lastResult: "error" },
    } }, new Set(["canary", "recent", "undated"]))
    const md = buildDigest({ now: NOW, timeZone: "America/Chicago", alerts: [], failingJobs, reviewFailed: [], reviewOpen: 0,
      reviewByStatus: {}, diskPct: 50, docDrift: 0, results: [], due: [], nightWatch: { mode: "quiet", bullets: [], factsChecked: 1 }, nudge: null, nightLane: null }).markdown
    expect(md).toContain("- canary: 3 consecutive (crash, exit 2), last run 2026-12-20 03:00 (6d ago)\n")
    expect(md).toContain("- recent: 1 consecutive (error), last run 2026-12-26 06:02\n")
    expect(md).toContain("- undated: 1 consecutive (error), last run unknown\n")
  })
})
