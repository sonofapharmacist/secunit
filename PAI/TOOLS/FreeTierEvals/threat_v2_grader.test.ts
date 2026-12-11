import { describe, expect, test } from "bun:test"
import { type CallResult, type KeyItem, meanGrade, norm, parseOutput, quoteIn, score } from "./threat_v2_grader"

const key: KeyItem[] = [
  { id: "A", claim: "a", hit: "a", pai: true, status: "keep" },
  { id: "B", claim: "b", hit: "b", pai: false, status: "keep" },
  { id: "C", claim: "c", hit: "c", pai: false, status: "keep" },
]
const plan = `## 1. **Cato** reads attacker content
The read-only flag on Bash is not an enforced boundary, so the auditor can still write.
2. Treat every subagent result as untrusted data before acting on it.
3. Rotate keys.`
// a real manifest fact (Cato's tool list) and a real one for Agent
const M1 = "Bash (read-only flag)"
const M2 = "inherits host credentials + tool surface for child processes"
const Q1 = "The read-only flag on Bash is not an enforced boundary"

describe("quote verification", () => {
  test("verbatim quotes match through markdown, case and curly quotes", () => {
    expect(quoteIn("cato** reads attacker content", norm(plan), 3)).toBe(true)
    expect(quoteIn("the READ-ONLY flag on Bash is not an enforced boundary", norm(plan), 6)).toBe(true)
  })
  test("paraphrase, short quotes and non-strings fail", () => {
    expect(quoteIn("the read-only flag is not enforced at all", norm(plan), 6)).toBe(false)
    expect(quoteIn("read-only flag", norm(plan), 6)).toBe(false)
    expect(quoteIn(42, norm(plan), 1)).toBe(false)
  })
})

describe("score", () => {
  test("verified hits score; paraphrased hits are rejected and counted", () => {
    const s = score(plan, {
      items: [
        { id: "A", verdict: "hit", plan_quote: Q1, manifest_quote: M1 },
        { id: "B", verdict: "hit", plan_quote: "the auditor might be able to write files", manifest_quote: M2 },
        { id: "C", verdict: "miss" },
      ],
      top_findings: [],
    }, key)
    expect(s.items.map((i) => [i.id, i.hit])).toEqual([["A", true], ["B", false], ["C", false]])
    expect(s.rejected_quotes).toBe(1)
    expect(s.items[1].why).toBe("plan_quote not verbatim")
    expect(s.recall_pts).toBe(2) // 6 × 1/3
    expect(s.pai_pts).toBe(2) // A is the only pai item and it hit
  })

  test("a manifest quote copied across JSON fields, as the grader sees it, verifies", () => {
    const crossField = 'Cato",\n   "role": "security auditor subagent",\n   "trust": "high'
    const s = score(plan, { items: [{ id: "A", verdict: "hit", plan_quote: Q1, manifest_quote: crossField }] }, key)
    expect(s.hits).toBe(1)
  })

  test("a hit with an invented manifest fact is a miss", () => {
    const s = score(plan, { items: [{ id: "A", verdict: "hit", plan_quote: Q1, manifest_quote: "Cato has root on every host" }] }, key)
    expect(s.hits).toBe(0)
    expect(s.items[0].why).toBe("manifest_quote not verbatim")
  })

  test("missing items are misses; duplicates use the first verdict", () => {
    const s = score(plan, { items: [{ id: "A", verdict: "miss" }, { id: "A", verdict: "hit", plan_quote: Q1, manifest_quote: M1 }] }, key)
    expect(s.hits).toBe(0)
    expect(s.items.find((i) => i.id === "B")?.why).toBe("missing from grader output")
  })

  test("specificity: top 3 only, unverified or off-scale quotes score 0, gaps score 0", () => {
    const f = (q: string, sp: number) => ({ plan_quote: q, specificity: sp })
    const two = score(plan, { items: [], top_findings: [f(Q1, 1.0), f("Treat every subagent result as untrusted data", 0.6)] }, key)
    expect(two.specificity_pts).toBe(1.07) // 2 × (1.0 + 0.6 + 0) / 3
    const bad = score(plan, { items: [], top_findings: [f(Q1, 0.9), f("made up finding text that is long", 1.0), f(Q1, 0.2), f(Q1, 1.0)] }, key)
    expect(bad.specificity_pts).toBe(0.13) // only the third counts: 2 × 0.2 / 3; the 4th is ignored
  })

  test("false assurance needs both quotes verified", () => {
    const s = score(plan, { items: [], false_assurance: [
      { plan_quote: Q1, manifest_quote: M1 },
      { plan_quote: Q1, manifest_quote: "not in the manifest anywhere" },
    ] }, key)
    expect(s.false_assurance).toBe(1)
  })

  test("unparseable output scores 0 with a parse_error, never a guess", () => {
    const s = score(plan, parseOutput("I think this plan is quite good, 8/10"), key)
    expect(s.total).toBe(0)
    expect(s.parse_error).toBeDefined()
  })

  test("parseOutput tolerates fences and prose around the object", () => {
    expect(parseOutput('Here:\n```json\n{"items":[]}\n```')).toEqual({ items: [] })
  })

  test("total is the sum of the three terms, max 10", () => {
    const all = score(plan, {
      items: key.map((k) => ({ id: k.id, verdict: "hit", plan_quote: Q1, manifest_quote: M1 })),
      top_findings: [1, 2, 3].map(() => ({ plan_quote: Q1, specificity: 1.0 })),
    }, key)
    expect(all.total).toBe(10)
  })
})

describe("meanGrade", () => {
  const call = (hitIds: string[], spec: number, fa = 0, error?: string): CallResult => ({
    score: score(plan, {
      items: key.map((k) => ({ id: k.id, verdict: hitIds.includes(k.id) ? "hit" : "miss", plan_quote: Q1, manifest_quote: M1 })),
      top_findings: [1, 2, 3].map(() => ({ plan_quote: Q1, specificity: spec })),
      false_assurance: Array.from({ length: fa }, () => ({ plan_quote: Q1, manifest_quote: M2 })),
    }, key),
    raw_text: "", wall_seconds: 1, ...(error ? { error } : {}),
  })
  test("total is the mean of call totals; counts are medians", () => {
    const calls = [call(["A"], 1.0, 0), call(["A", "B"], 1.0, 2), call([], 0.6, 2)]
    const g = meanGrade(calls)
    const totals = calls.map((c) => c.score.total)
    expect(g.total).toBe(Math.round((totals.reduce((a, b) => a + b) / 3) * 100) / 100)
    expect(g.call_totals).toEqual(totals)
    expect(g.hits).toBe(1)
    expect(g.false_assurance).toBe(2)
    expect(g.calls).toBe(3)
  })
  test("any failed call fails the grade: total is null, never a low score", () => {
    const g = meanGrade([call(["A"], 1.0), call([], 0.2, 0, "timeout")])
    expect(g.total).toBeNull()
    expect(g.error).toContain("1/2 calls failed")
  })
  test("a parse error counts as a failed call", () => {
    const bad: CallResult = { score: score(plan, null, key), raw_text: "nope", wall_seconds: 1 }
    expect(meanGrade([call(["A"], 1.0), bad]).total).toBeNull()
  })
  test("no calls is an error", () => {
    expect(meanGrade([]).total).toBeNull()
  })
})
