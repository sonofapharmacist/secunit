import { describe, expect, test } from "bun:test"
import { candidates, hits, parseIsa, pick, verifyNudge, type NudgeLog } from "./Nudge"

const DAY = 864e5
const NOW = Date.parse("2026-10-04T12:00:00Z")
const isaText = (phase: string, updated: string, extra = "") => `---
task: "Do the thing"
phase: ${phase}
progress: 1/3
updated: ${updated}
---

## Criteria
- [x] ISC-1: Done already.
- [ ] ISC-2: A written architecture decision names the scanner (Trivy | Grype | both) with a stated rationale.
- [ ] ISC-3: ~~ISC-3: [DROPPED]~~
${extra}
## Decisions

**D9 — Unraid agent viability.** Unraid's OS is non-persistent (boots from USB into RAM); use \`docker run trivy\`.

## Changelog
`

describe("candidates", () => {
  const mk = (slug: string, phase: string, daysAgo: number) => parseIsa(slug, isaText(phase, new Date(NOW - daysAgo * DAY).toISOString()))!
  test("oldest idle first; excludes closed, paused, fresh, and recently nudged", () => {
    const isas = [mk("a", "build", 10), mk("b", "execute", 40), mk("c", "complete", 90), mk("d", "paused", 90), mk("e", "build", 2), mk("f", "verify", 20)]
    const log: NudgeLog[] = [{ date: "", slug: "f", step: "", at: new Date(NOW - 3 * DAY).toISOString(), isa_updated_at_nudge: 0 }]
    expect(candidates(isas, log, NOW).map((i) => i.slug)).toEqual(["b", "a"])
  })
  test("an ISA nudged 8 days ago is eligible again", () => {
    const log: NudgeLog[] = [{ date: "", slug: "a", step: "", at: new Date(NOW - 8 * DAY).toISOString(), isa_updated_at_nudge: 0 }]
    expect(candidates([mk("a", "build", 30)], log, NOW).map((i) => i.slug)).toEqual(["a"])
  })
  test("dropped criteria don't count as open", () => {
    expect(mk("a", "build", 30).open).toHaveLength(1)
  })
})

describe("verifyNudge", () => {
  const isa = parseIsa("x", isaText("build", "2026-09-01T00:00:00Z"))!
  test("a quote from an open criterion and an in-ISA command pass", () => {
    expect(verifyNudge({ step: "Decide: Trivy only? Then run `docker run trivy`.", criterion_quote: "names the scanner (Trivy | Grype | both)", blocked_on_decision: true }, isa)).toEqual({ ok: true })
  })
  // The three ungrounded cases from the spike all quoted the Decisions section.
  test("a quote from the Decisions section is rejected (spike: homelab-security-scoping D9)", () => {
    const v = verifyNudge({ step: "Decide D9", criterion_quote: "D9 — Unraid agent viability. Unraid's OS is non-persistent", blocked_on_decision: true }, isa)
    expect(v.ok).toBe(false)
  })
  test("a quote of a criterion that isn't open is rejected (spike: chunked-diff ISC-40)", () => {
    expect(verifyNudge({ step: "x", criterion_quote: "ISC-1: Done already.", blocked_on_decision: false }, isa).ok).toBe(false)
  })
  test("a backticked path not in the ISA is rejected (spike: unraid-rot-cleanup /config mapping)", () => {
    const v = verifyNudge({ step: "Check `/mnt/user/appdata/czkawka/config`", criterion_quote: "names the scanner (Trivy | Grype | both)", blocked_on_decision: false }, isa)
    expect(v).toEqual({ ok: false, reason: "`/mnt/user/appdata/czkawka/config` not in the ISA" })
  })
  test("too-short quotes are rejected", () => {
    expect(verifyNudge({ step: "x", criterion_quote: "ISC-2", blocked_on_decision: false }, isa).ok).toBe(false)
  })
})

describe("pick", () => {
  const isas = [10, 20, 30, 40].map((d, i) => parseIsa(`isa${i}`, isaText("build", new Date(NOW - d * DAY).toISOString()))!)
  const reply = (p: object) => (async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(p) } }], usage: {} }))) as any
  test("ungrounded every time → tries the 3 oldest, then returns nothing", async () => {
    let calls = 0
    const f = (async (...a: any[]) => { calls++; return reply({ step: "x", criterion_quote: "D9 — Unraid agent viability. Unraid's OS", blocked_on_decision: false })() }) as any
    const r = await pick(NOW, { isas, log: [], fetchImpl: f, logCalls: false })
    expect(r.isa).toBeNull()
    expect(calls).toBe(3)
    expect(r.tried.map((t) => t.slug)).toEqual(["isa3", "isa2", "isa1"])
  })
  test("first grounded proposal wins", async () => {
    const r = await pick(NOW, { isas, log: [], fetchImpl: reply({ step: "Write the decision.", criterion_quote: "names the scanner (Trivy | Grype | both)", blocked_on_decision: true }), logCalls: false })
    expect(r.isa?.slug).toBe("isa3")
  })
  test("endpoint down → nothing, no throw", async () => {
    const r = await pick(NOW, { isas, log: [], fetchImpl: (async () => new Response("", { status: 503 })) as any, logCalls: false })
    expect(r.isa).toBeNull()
  })
})

describe("hits", () => {
  const at = new Date(NOW - 5 * DAY).toISOString()
  const log: NudgeLog[] = [
    { date: "", slug: "hit", step: "", at, isa_updated_at_nudge: 0 },
    { date: "", slug: "miss", step: "", at, isa_updated_at_nudge: 0 },
    { date: "", slug: "late", step: "", at, isa_updated_at_nudge: 0 },
    { date: "", slug: "fresh", step: "", at: new Date(NOW - 3600_000).toISOString(), isa_updated_at_nudge: 0 },
  ]
  const upd: Record<string, number> = { hit: Date.parse(at) + 3600_000, miss: Date.parse(at) - DAY, late: Date.parse(at) + 3 * DAY, fresh: 0 }
  test("hit within 48h, miss otherwise, pending while the window is open", () => {
    expect(hits(log, (s) => upd[s] ?? null, NOW)).toEqual({ hit: 1, miss: 2, pending: 1, rate: 1 / 3 })
  })
})
