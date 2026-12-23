import { describe, expect, test } from "bun:test"
import { alertFacts, assemble, BRIEF_CAP, jobFacts, missingRuns, numberFacts, REFUSAL_RE, securityFacts, systemdFact, tallyJobs, ubullmFact, ubullmWatchFact, verifyBullets, type Bullet, type Fact } from "./NightWatch"
import { localJson } from "./lib/local-json"

const run = (name: string, out = "nothing to report", status = "completed") =>
  out === "nothing to report" ? { msg: `${name} ${status} — nothing to report` } : { msg: `${name} ${status} — dispatched to log`, outputPreview: out }

describe("collect: jobs and severity", () => {
  test("quiet jobs are fyi; failed runs are action", () => {
    const f = jobFacts(tallyJobs([run("healthcheck"), run("healthcheck"), run("backup", "x", "failed")]))
    expect(f.find((x) => x.text.startsWith("job healthcheck"))!.severity).toBe("fyi")
    expect(f.find((x) => x.text.startsWith("job backup"))!.severity).toBe("action")
  })

  test("a once-a-day job whose output is a refusal is action (memory-consolidation signature)", () => {
    const f = jobFacts(tallyJobs([run("memory-consolidation", "I don't have access to a Bash/shell execution tool in this environment")]))
    expect(f[0].severity).toBe("action")
    expect(f[0].text).toContain("declined or faked its work: I don")
    expect(REFUSAL_RE.test('<invoke name="bash">')).toBe(true)
    expect(REFUSAL_RE.test("Logged snapshot to anthropic-cost.jsonl")).toBe(false)
  })

  test("the same non-quiet output 3+ times is action (airgradient signature)", () => {
    const f = jobFacts(tallyJobs([1, 2, 3].map(() => run("airgradient-poll", "AirGradient poll skipped: AIRGRADIENT_TOKEN not set"))))
    expect(f[0].severity).toBe("action")
    expect(f[0].text).toContain("AIRGRADIENT_TOKEN not set")
  })

  test("identical routine success output repeated is NOT action (cost-tracker 'No alerts.')", () => {
    const f = jobFacts(tallyJobs([1, 2, 3, 4].map(() => run("cost-tracker", "Logged snapshot to anthropic-cost.jsonl No alerts."))))
    expect(f[0].severity).toBe("fyi")
    const g = jobFacts(tallyJobs([1, 2, 3].map(() => run("cost-tracker", "Logged snapshot 🚨 127 NEW API-risk call site(s) since baseline"))))
    expect(g[0].severity).toBe("action")
  })

  test("drill jobs and drill/probe alerts (by alert id) are fyi and shown verbatim", () => {
    const j = jobFacts(tallyJobs([run("breaker-drill", "x", "failed")]))[0]
    expect(j.severity).toBe("fyi")
    expect(j.shown).toBe(true)
    const a = alertFacts([
      { ts: "", title: "Canary token tripped", message: "detected in session probe-se", severity: "P0", source: "canary-inspector", id: "canary-probe-se" },
      { ts: "", title: "Pulse job stopped: breaker-drill", message: "paused", severity: "P1", source: "pulse-breaker", id: "breaker-breaker-drill" },
      { ts: "", title: "Hook integrity canary", message: "Uncommitted change", severity: "P1", source: "hook-canary" },
    ])
    expect(a.find((x) => x.text.includes("Canary token"))).toMatchObject({ severity: "fyi", shown: true })
    expect(a.find((x) => x.text.includes("breaker-drill"))).toMatchObject({ severity: "fyi", shown: true })
    expect(a.find((x) => x.text.includes("Hook integrity"))!.severity).toBe("action")
  })

  test("courier release pings merge into one shown fyi line, deduped by commit; a failing release stays action", () => {
    const rel = (sha: string, t: string, title: string) => ({ ts: "", title, message: `Cleartext Courier released "${t}" (${sha}, 22 files). Live and verified: https://x`, severity: "P1", source: "courier-release" })
    const a = alertFacts([
      rel("aac291e", "Agentic Tool", "(held overnight) Pulse: courier-release"),
      rel("aaf8066", "Holiday Bonuses", "Pulse: courier-release"),
      rel("aaf8066", "Holiday Bonuses", "(held overnight) Pulse: courier-release"),
      { ts: "", title: "Pulse: courier-release", message: "release failed: build error", severity: "P1", source: "courier-release" },
    ])
    const merged = a.filter((x) => x.text.includes("Cleartext Courier"))
    expect(merged).toHaveLength(1)
    expect(merged[0]).toMatchObject({ severity: "fyi", shown: true, text: '📰 Cleartext Courier released "Agentic Tool" (aac291e); "Holiday Bonuses" (aaf8066)' })
    expect(a.filter((x) => x.severity === "action").map((x) => x.text)).toEqual([expect.stringContaining("release failed")])
  })

  test("free text naming a probe or drill does not downgrade a real alert (review finding 1cc60c85)", () => {
    const a = alertFacts([
      { ts: "", title: "Canary token tripped in drill-mode", message: "input: curl probe-x.example", severity: "P0", source: "probe-drill", id: "canary-3f9a2c1b" },
      { ts: "", title: "Canary token tripped", message: "no id on this row, see probe-x", severity: "P0", source: "canary-inspector" },
    ])
    expect(a.filter((x) => x.text.startsWith("P0")).map((x) => x.severity)).toEqual(["action", "action"])
  })

  test("drill facts reach the brief verbatim even when the model writes nothing", () => {
    const f = numberFacts([...alertFacts([{ ts: "", title: "Canary token tripped", message: "m", severity: "P0", source: "canary-inspector", id: "canary-probe-se" }])])
    const s = assemble(f, [], [])
    expect(s.bullets.map((x) => x.text)).toContain('P0 alert "Canary token tripped": m (canary-inspector) (drill)')
    expect(s.bullets.find((x) => x.text.includes("(drill)"))!.bucket).toBe("fyi")
  })

  test("daily-or-more-frequent enabled jobs with no run are action; weekly and disabled are skipped", () => {
    const toml = `[[job]]\nname = "every-2m"\nschedule = "*/2 * * * *"\n\n[[job]]\nname = "daily"\nschedule = "0 3 * * *"\n\n[[job]]\nname = "weekly"\nschedule = "30 4 * * 0"\n\n[[job]]\nname = "off"\nschedule = "0 1 * * *"\nenabled = false\n`
    const m = missingRuns(toml, new Set(["every-2m"]), new Set(["every-2m", "daily", "weekly", "off"]), "night-watch")
    expect(m.map((x) => x.text.split(" ")[1])).toEqual(["daily"])
    expect(m[0].severity).toBe("action")
  })

  test("a job that has never run is a fyi 'first run pending'; Night Watch never flags itself (2026-10-04 false alarms)", () => {
    const toml = `[[job]]\nname = "night-watch"\nschedule = "45 6 * * *"\n\n[[job]]\nname = "nudge"\nschedule = "50 6 * * *"\n`
    const m = missingRuns(toml, new Set(), new Set(["night-watch"]), "night-watch")
    expect(m).toEqual([{ source: "pulse", severity: "fyi", text: 'job nudge (schedule "50 6 * * *") is new: first run pending' }])
  })
})

const facts: Fact[] = numberFacts([
  { source: "pulse", severity: "action", text: "job airgradient-poll: 287 runs, 0 failed, 0 nothing-to-report; latest output: AirGradient poll skipped: AIRGRADIENT_TOKEN not set" },
  { source: "git", severity: "fyi", text: "commit cb736ab3 work: ISA" },
])
const b = (text: string, f: string[], bucket: Bullet["bucket"] = "action"): Bullet => ({ text, facts: f, bucket })

describe("systemd checks", () => {
  test("a systemctl call that fails is a warning, not 'no failed units'", () => {
    expect(systemdFact({ status: 1, stdout: "", stderr: "Failed to connect to bus: No medium found" })).toMatchObject({ severity: "action", text: expect.stringContaining("Failed to connect to bus") })
    expect(systemdFact({ status: null, error: new Error("spawn systemctl ENOENT") }).severity).toBe("action")
    expect(systemdFact({ status: 0, stdout: "" }).severity).toBe("fyi")
    expect(systemdFact({ status: 0, stdout: "foo.service loaded failed failed Foo\n" }).text).toBe("failed user units on your-pai-host: foo.service")
  })
  test("your-inference-host: ssh failure is named; an inactive unit (exit 3) is reported by state", () => {
    expect(ubullmFact({ status: 255, stdout: "", stderr: "ssh: connect to host your-inference-host port 22: Connection timed out" }).text).toContain("your-inference-host check failed: ssh: connect")
    expect(ubullmFact({ status: 3, stdout: "active\ninactive\n" })).toMatchObject({ severity: "action", text: "your-inference-host llama-server active, llama-server-fast inactive" })
    expect(ubullmFact({ status: 0, stdout: "active\nactive\n" }).severity).toBe("fyi")
  })
  test("your-inference-host-watch: quiet only counts as healthy when the jobs are alive and recent", () => {
    const now = 2_000_000_000
    const out = (unit: string, tw: number, adv: number) => ({ status: unit === "active" ? 0 : 3, stdout: `${unit}\ntripwire ${tw}\nadvisories ${adv}\n` })
    expect(ubullmWatchFact(out("active", now - 3600, now - 6 * 86400), now).severity).toBe("fyi")
    expect(ubullmWatchFact(out("inactive", now - 3600, now - 3600), now)).toMatchObject({ severity: "action", text: expect.stringContaining("tripwire path unit inactive") })
    expect(ubullmWatchFact(out("active", now - 3600, now - 9 * 86400), now).text).toContain("advisories last succeeded 9d ago")
    expect(ubullmWatchFact(out("active", 0, now), now).text).toContain("tripwire never succeeded")
    expect(ubullmWatchFact({ status: 255, stdout: "", stderr: "ssh: connect to host your-inference-host port 22: Connection timed out" }, now).text).toContain("your-inference-host-watch check failed")
  })
})

describe("verify", () => {
  test("a faithful bullet passes, including its own (F1) reference and a causal phrase stated in the fact", () => {
    expect(verifyBullets([b("Job `airgradient-poll` skipped 287 times due to AIRGRADIENT_TOKEN not set (F1).", ["F1"])], facts)).toEqual([])
  })
  test("unknown fact id", () => {
    expect(verifyBullets([b("x", ["F9"])], facts).map((p) => p.kind)).toContain("unknown-fact-id")
  })
  test("number not in cited facts", () => {
    expect(verifyBullets([b("Job ran 300 times.", ["F1"])], facts).map((p) => p.kind)).toEqual(["number-not-in-cited-facts"])
    // Substrings of a cited number are not that number (review finding 4db3cf5e): the fact says 287.
    expect(verifyBullets([b("Job ran 28 times.", ["F1"])], facts).map((p) => p.kind)).toEqual(["number-not-in-cited-facts"])
    expect(verifyBullets([b("Job ran 287 times.", ["F1"])], facts)).toEqual([])
  })
  test("identifier not in cited facts", () => {
    expect(verifyBullets([b("Commit `deadbeef` landed.", ["F2"], "fyi")], facts).map((p) => p.kind)).toEqual(["identifier-not-in-cited-facts"])
  })
  test("a causal clause that restates the fact is not speculation", () => {
    expect(verifyBullets([b("Job `airgradient-poll` skipped every run because AIRGRADIENT_TOKEN is not set.", ["F1"])], facts)).toEqual([])
  })
  test("speculation whose cause isn't in the facts", () => {
    expect(verifyBullets([b("Job `airgradient-poll` is likely broken by a network issue.", ["F1"])], facts).map((p) => p.kind)).toContain("speculation")
  })
  test("action bucket without an action fact", () => {
    expect(verifyBullets([b("Commit `cb736ab3` landed.", ["F2"], "action")], facts).map((p) => p.kind)).toEqual(["action-without-action-fact"])
  })
})

describe("assemble and fallback", () => {
  test("action items are the facts' own text first; verified fyi bullets follow with refs stripped", () => {
    const bullets = [b("Commit `cb736ab3` landed (F2).", ["F2"], "fyi"), b("Job `airgradient-poll` skipped 287 times (F1).", ["F1"])]
    const s = assemble(facts, bullets, verifyBullets(bullets, facts))
    expect(s.mode).toBe("model")
    expect(s.bullets).toEqual([{ text: facts[0].text, bucket: "action" }, { text: "Commit `cb736ab3` landed.", bucket: "fyi" }])
  })
  test("SDR F5: a verified but downplaying action bullet never reaches the brief; the fact's text does", () => {
    const bullets = [b("Routine skip of `airgradient-poll`, no action needed.", ["F1"]), b("Commit `cb736ab3` landed.", ["F2"], "fyi")]
    expect(verifyBullets(bullets, facts)).toEqual([]) // the verifier alone can't catch tone
    const texts = assemble(facts, bullets, []).bullets.map((x) => x.text)
    expect(texts).not.toContain("Routine skip of `airgradient-poll`, no action needed.")
    expect(texts[0]).toBe(facts[0].text)
  })
  test("SDR F3: action facts are never capped; fyi only fills the room left under the cap", () => {
    const many = numberFacts([...Array.from({ length: 12 }, (_, i) => ({ source: "pulse", severity: "action" as const, text: `job j${i} failed` })), { source: "git", severity: "fyi", text: "commit cb736ab3 work: ISA" }])
    const fyi = [b("Commit `cb736ab3` landed.", ["F13"], "fyi")]
    const s = assemble(many, fyi, verifyBullets(fyi, many))
    expect(s.bullets.filter((x) => x.bucket === "action")).toHaveLength(12)
    expect(s.bullets.filter((x) => x.bucket === "fyi")).toHaveLength(0)
    expect(assemble(many, null, []).bullets).toHaveLength(12)
    const few = numberFacts([{ source: "pulse", severity: "action", text: "job a failed" }, ...Array.from({ length: 12 }, (_, i) => ({ source: "git", severity: "fyi" as const, text: `commit c${i}` }))])
    const fyis = Array.from({ length: 12 }, (_, i) => b(`Commit \`c${i}\`.`, [`F${i + 2}`], "fyi"))
    expect(assemble(few, fyis, verifyBullets(fyis, few)).bullets).toHaveLength(BRIEF_CAP)
  })
  test("model down → raw action facts, never empty", () => {
    const s = assemble(facts, null, [])
    expect(s.mode).toBe("raw")
    expect(s.bullets).toHaveLength(1)
    expect(s.bullets[0].text).toContain("airgradient-poll")
  })
  test("more than 30% failing bullets → raw", () => {
    const bullets = [b("Ran 999 times.", ["F1"]), b("Job `airgradient-poll` skipped 287 times.", ["F1"])]
    expect(assemble(facts, bullets, verifyBullets(bullets, facts)).mode).toBe("raw")
  })
  test("no action facts and no model → quiet", () => {
    expect(assemble([facts[1]], null, []).mode).toBe("quiet")
  })
  test("a failing local endpoint yields ok:false (stubbed fetch, nothing logged)", async () => {
    const r = await localJson({ tier: "standard", caller: "test", system: "s", user: "u", schema: {}, log: false, baseUrl: "http://stub", fetchImpl: (async () => new Response("boom", { status: 503 })) as any })
    expect(r.ok).toBe(false)
    expect(assemble(facts, r.ok ? [] : null, []).mode).toBe("raw")
  })
})

describe("security facts (SDR F2)", () => {
  test("no events → one fyi 'none' fact", () => {
    expect(securityFacts([], 0)).toEqual([{ source: "security", severity: "fyi", text: "0 security events: none" }])
  })
  test("drill and probe sessions collapse to a fyi count and never raise action", () => {
    const f = securityFacts([{ eventType: "injection", sessionId: "drill-p0-1", inspector: "CanaryInspector" }, { eventType: "block", sessionId: "probe-x", inspector: "CanaryInspector" }], 0)
    expect(f.every((x) => x.severity === "fyi")).toBe(true)
    expect(f.map((x) => x.text)).toContain("2 security events from drill/probe sessions")
  })
  test("a live canary, injection or exfiltration event is action; plain blocks are fyi", () => {
    expect(securityFacts([{ eventType: "block", sessionId: "abc", inspector: "PatternInspector" }], 0)[0].severity).toBe("fyi")
    const hot = securityFacts([{ eventType: "block", sessionId: "abc", inspector: "CanaryInspector" }, { eventType: "block", sessionId: "def", inspector: "PatternInspector" }], 0)[0]
    expect(hot.severity).toBe("action")
    expect(hot.text).toBe("2 security events: block=2 (1 canary/injection/exfiltration)")
    expect(securityFacts([{ eventType: "exfiltration", sessionId: "s" }], 0)[0].severity).toBe("action")
  })
  test("unreadable event files are an action fact, not silence", () => {
    expect(securityFacts([], 2).find((x) => x.text.includes("unreadable"))?.severity).toBe("action")
  })
})
