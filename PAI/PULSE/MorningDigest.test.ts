import { describe, expect, test } from "bun:test"
import { type AlertRow, type DigestInput, buildDigest, dueItems, enabledJobs, NW_MISSING } from "./MorningDigest"

const NOW = Date.parse("2026-10-03T12:00:00Z") // 07:00 CDT
const base = (over: Partial<DigestInput> = {}): DigestInput => ({
  now: NOW, timeZone: "America/Chicago", alerts: [], failingJobs: [], reviewFailed: [], reviewOpen: 3,
  reviewByStatus: { new: 3 }, diskPct: 37, docDrift: 86, results: [], due: [], nightWatch: { mode: "quiet", bullets: [], factsChecked: 30 }, nudge: null, nightLane: null, ...over,
})
const row = (over: Partial<AlertRow>): AlertRow => ({ ts: "2026-10-03T09:00:00Z", title: "t", message: "m", severity: "P2", ...over })

describe("morning digest (ISC-17..20)", () => {
  test("empty day sends one line that names the state (ISC-20)", () => {
    const d = buildDigest(base({ alerts: [row({ source: "nightly-review", title: "Nightly review: pai-config", message: "0 finding(s)" })] }))
    expect(d.empty).toBe(true)
    expect(d.title).toBe("PAI digest 2026-10-03: quiet")
    expect(d.markdown.split("\n")).toHaveLength(1)
    expect(d.markdown).toContain("Nightly review ran (1 repo)")
    expect(d.markdown).toContain("disk 37%")
  })
  test("a quiet day with no review tally says the review did not report", () => {
    expect(buildDigest(base()).markdown).toContain("Nightly review did not report")
  })
  test("pushed and held alerts are listed with their governor outcome (ISC-17)", () => {
    const d = buildDigest(base({ alerts: [
      row({ severity: "P1", source: "nightly-review", title: "New high finding in pai", governor: "hold-quiet" }),
      row({ severity: "P0", source: "canary-inspector", title: "Canary token tripped", governor: "send" }),
      row({ severity: "P1", source: "x", title: "dup", governor: "dedup" }),
    ] }))
    expect(d.empty).toBe(false)
    expect(d.markdown).toContain("P1 nightly-review: New high finding in pai _(hold-quiet)_")
    expect(d.markdown).toContain("P0 canary-inspector: Canary token tripped")
    expect(d.markdown).not.toContain("dup")
  })
  test("site release pings collapse to one line in Pushed or held", () => {
    const rel = (sha: string, governor: string) => row({ severity: "P1", source: "site-release", title: "Pulse: site-release", governor, message: `Example Site released "T${sha}" (${sha}, 3 files). Live` })
    const d = buildDigest(base({ alerts: [rel("aac291e", "release"), rel("aaf8066", "hold-quiet"), rel("aaf8066", "release"), row({ severity: "P0", source: "canary-inspector", title: "Canary token tripped", governor: "send" })] }))
    expect(d.markdown).toContain("**Pushed or held (4)**")
    expect(d.markdown).toContain("- 📰 site-release: 2 releases (3 pings merged)")
    expect(d.markdown).not.toContain("P1 site-release")
    expect(d.markdown).toContain("P0 canary-inspector: Canary token tripped")
  })
  test("includes review tally, failing jobs, results, disk and drift (ISC-18)", () => {
    const d = buildDigest(base({
      alerts: [row({ source: "nightly-review", title: "Nightly review: my-app", message: "2 finding(s): 1 new" }), row({ source: "cost-tracker", title: "cost" })],
      failingJobs: [{ name: "latency-drift-check", failures: 3, lastResult: "error", lastRun: null }],
      results: [{ path: "confirm-01/confirm-summary.jsonl", line: "CONFIRMED" }],
      diskPct: 85,
    }))
    expect(d.markdown).toContain("my-app: 2 finding(s): 1 new")
    expect(d.markdown).toContain("latency-drift-check: 3 consecutive")
    expect(d.markdown).toContain("confirm-01/confirm-summary.jsonl: CONFIRMED")
    expect(d.markdown).toContain("cost-tracker: 1")
    expect(d.markdown).toContain("disk 85%")
    expect(d.markdown).toContain("⚠ disk high")
    expect(d.markdown).toContain("doc drift 86")
  })
  test("links to Pulse on full and quiet days when PAI_PULSE_URL is set (ISC-18)", () => {
    const url = "http://pulse.example:31337"
    const full = buildDigest(base({ pulseUrl: url, failingJobs: [{ name: "j", failures: 3, lastResult: "error", lastRun: null }] }))
    expect(full.markdown).toContain(`[Pulse](${url})`)
    const quiet = buildDigest(base({ pulseUrl: url }))
    expect(quiet.empty).toBe(true)
    expect(quiet.markdown.split("\n")).toHaveLength(1)
    expect(quiet.markdown).toContain(`[Pulse](${url})`)
    expect(buildDigest(base()).markdown).not.toContain("[Pulse]")
  })
  test("a failed review run (bad repo path) is never a quiet day", () => {
    const d = buildDigest(base({ reviewFailed: [{ label: "dinenasty", exit: 1 }] }))
    expect(d.empty).toBeFalsy()
    expect(d.markdown).toContain("dinenasty: review FAILED (exit 1)")
  })
  test("prompt-title chatter alone is still a quiet day", () => {
    const d = buildDigest(base({ alerts: [row({ source: "prompt-title", title: "Working on", message: "x" })] }))
    expect(d.empty).toBe(true)
  })
})

describe("enabledJobs", () => {
  test("disabled jobs are excluded; comments and other tables ignored", () => {
    const toml = `[settings]\nname = "x"\n\n[[job]]\nname = "a"\nenabled = true\n\n# note\n[[job]]\nname = "tldr-scrape"\nenabled = false\n\n[[job]]\nname = "c"\n`
    expect([...enabledJobs(toml)]).toEqual(["a", "c"])
  })
  test("matches the live PULSE.toml: tldr-scrape off, morning-digest on", async () => {
    const live = enabledJobs(await Bun.file(new URL("./PULSE.toml", import.meta.url)).text())
    expect(live.has("tldr-scrape")).toBe(false)
    expect(live.has("morning-digest")).toBe(true)
  })
})

describe("due items (alerting ISA D5)", () => {
  const isa = (phase: string, body: string) => `---\nphase: ${phase}\n---\n${body}`
  test("lines due today or earlier, oldest first; future and checked-off lines skipped", () => {
    const items = dueItems([
      { where: "20261001-alerting", content: isa("build", [
        "- [ ] ISC-23: breaker drill in daylight due: 2026-10-03",
        "- [x] ISC-22: first live run due: 2026-10-02",
        "- **Trial check-in** due: 2026-10-11 (keep at ≥ 20%)",
      ].join("\n")) },
      { where: "memory/feedback_x.md", content: "- Re-derive the floor due: 2026-09-30" },
    ], "2026-10-03")
    expect(items).toEqual([
      { date: "2026-09-30", text: "Re-derive the floor", where: "memory/feedback_x.md" },
      { date: "2026-10-03", text: "ISC-23: breaker drill in daylight", where: "20261001-alerting" },
    ])
  })
  test("an action clause after an em dash replaces the criterion text", () => {
    const [i] = dueItems([{ where: "your-inference-host", content: isa("execute", "- [ ] ISC-24: At least 2 jobs run for 7 days. (Lowered from 3.) — read `CascadeReport.ts --days 7` due: 2026-10-10") }], "2026-10-10")
    expect(i.text).toBe("ISC-24: read `CascadeReport.ts --days 7`")
  })
  test("a marker quoted in backticks is an example, not a commitment", () => {
    // 2026-10-03 digest: the due-marker memory note's example line surfaced as a real item.
    const note = "When I set a follow-up I write it like `- [ ] ISC-23: <criterion> — daylight drill due: 2026-10-03`. The digest lists it."
    expect(dueItems([{ where: "memory/feedback_due_marker_for_followups.md", content: note }], "2026-10-03")).toEqual([])
  })
  test("closed ISAs never surface their dates", () => {
    for (const phase of ["complete", "abandoned", "superseded"])
      expect(dueItems([{ where: "s", content: isa(phase, "- check due: 2026-01-01") }], "2026-10-03")).toEqual([])
  })
  test("a due item makes the day notable and shows today/overdue", () => {
    const d = buildDigest(base({ due: [
      { date: "2026-10-01", text: "Doc-drift check-in", where: "memory/feedback_doc.md" },
      { date: "2026-10-03", text: "ISC-23 drill", where: "alerting" },
    ] }))
    expect(d.empty).toBe(false)
    expect(d.markdown).toContain("**Due (2)**")
    expect(d.markdown).toContain("- 2d overdue: Doc-drift check-in _(memory/feedback_doc.md)_")
    expect(d.markdown).toContain("- today: ISC-23 drill _(alerting)_")
  })
})

describe("night watch and nudge sections", () => {
  const nw = (bullets: Array<{ text: string; bucket: "action" | "fyi" }>, mode: "model" | "raw" = "model") => ({ mode, bullets })
  test("a Night Watch action item makes the day notable and leads the digest, action before fyi", () => {
    const d = buildDigest(base({ nightWatch: nw([{ text: "Commit `abc` landed", bucket: "fyi" }, { text: "Job `memory-consolidation` declined to run", bucket: "action" }]) }))
    expect(d.empty).toBe(false)
    const md = d.markdown
    expect(md.indexOf("**Night Watch**")).toBe(0)
    expect(md.indexOf("⚠ Job `memory-consolidation`")).toBeLessThan(md.indexOf("Commit `abc`"))
  })
  test("fyi-only Night Watch doesn't make a quiet day notable", () => {
    expect(buildDigest(base({ nightWatch: nw([{ text: "3 commits", bucket: "fyi" }]) })).empty).toBe(true)
  })
  test("raw mode is labeled so GP knows the model didn't phrase it", () => {
    expect(buildDigest(base({ nightWatch: nw([{ text: "job x failed", bucket: "action" }], "raw") })).markdown).toContain("**Night Watch (raw facts)**")
  })
  test("SDR F1: a missing Night Watch file makes the day notable and says so at the top", () => {
    const d = buildDigest(base({ nightWatch: null }))
    expect(d.empty).toBe(false)
    expect(d.markdown.startsWith("**Night Watch**\n- " + NW_MISSING)).toBe(true)
    expect(d.markdown).not.toContain("Nudge")
  })
  test("SDR F1: a quiet Night Watch is stated, never omitted, on quiet and busy days", () => {
    const quiet = buildDigest(base())
    expect(quiet.empty).toBe(true)
    expect(quiet.markdown).toContain("Night Watch: all quiet (30 facts checked).")
    expect(buildDigest(base({ due: [{ date: "2026-10-01", text: "x", where: "y" }] })).markdown).toContain("**Night Watch:** all quiet (30 facts checked).")
  })
  test("SDR F3: the digest doesn't re-cap Night Watch action items", () => {
    const bullets = Array.from({ length: 12 }, (_, i) => ({ text: `job j${i} failed`, bucket: "action" as const }))
    expect(buildDigest(base({ nightWatch: nw(bullets, "raw") })).markdown).toContain("job j11 failed")
  })
  test("the nudge rides along on a quiet day and on a busy one; blocked-on-decision reads as a decision", () => {
    const nudge = { slug: "20260820-homelab-security-scoping", idle_days: 40, step: "Trivy only?", blocked_on_decision: true }
    const quiet = buildDigest(base({ nudge }))
    expect(quiet.empty).toBe(true)
    expect(quiet.markdown).toContain("🪨 **Nudge** (20260820-homelab-security-scoping, idle 40d): decide: Trivy only?")
    expect(buildDigest(base({ nudge, nightWatch: nw([{ text: "x", bucket: "action" }]) })).markdown).toContain("🪨 **Nudge**")
  })
  test("a nudge file with no pick shows nothing", () => {
    expect(buildDigest(base({ nudge: { slug: null, idle_days: null } })).markdown).not.toContain("Nudge")
  })
})

describe("night lane line", () => {
  const tasks = [{ id: "a", outcome: "green" as const, wall_s: 300, timed_out: false, patch_lines: 12 }]
  test("green patches make the day notable and show the line", () => {
    const d = buildDigest(base({ nightLane: { date: "2026-10-15", tasks, restore: { ok: true, detail: "" } } }))
    expect(d.empty).toBeFalsy()
    expect(d.markdown).toContain("🌙 **Night lane:** 1 task, 1 green")
  })
  test("an empty-queue night says nothing; a skipped night rides along quietly", () => {
    expect(buildDigest(base({ nightLane: { date: "d", skipped: "empty queue", tasks: [] } })).markdown).not.toContain("Night lane")
    const q = buildDigest(base({ nightLane: { date: "d", skipped: "paused", tasks: [] } }))
    expect(q.empty).toBe(true)
    expect(q.markdown).toContain("skipped (paused)")
  })
  test("a failed restore is notable", () => {
    const d = buildDigest(base({ nightLane: { date: "d", tasks: [], restore: { ok: false, detail: "no alias" } } }))
    expect(d.empty).toBeFalsy()
    expect(d.markdown).toContain("prod restore failed")
  })
})
