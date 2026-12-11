import { describe, expect, test } from "bun:test"
import { joinSemgrep, normCwe, parseBenchmarkLabels, parseCwes, parseVerdict, splitOf } from "./corpus"
import { chooseGates, scoreGates, stats, wilsonLower, type VerdictRow } from "./gates"

describe("corpus", () => {
  test("DES CWE-326 normalizes to the Benchmark's CWE-327, so crypto findings can be true positives", () => {
    expect(normCwe(326)).toBe(327)
    expect(parseCwes(["CWE-326: Inadequate Encryption Strength"])).toEqual([327])
    const labels = parseBenchmarkLabels("# header\nBenchmarkTest00005,crypto,true,327\nBenchmarkTest00006,crypto,false,327\n")
    const semgrep = { results: [
      { path: "x/BenchmarkTest00005.java", check_id: "java.lang.security.audit.crypto.des-is-deprecated", start: { line: 40 }, extra: { message: "DES", metadata: { cwe: ["CWE-326: Inadequate Encryption Strength"] } } },
      { path: "x/BenchmarkTest00006.java", check_id: "java.lang.security.audit.crypto.des-is-deprecated", start: { line: 41 }, extra: { message: "DES", metadata: { cwe: ["CWE-326: x"] } } },
    ] }
    const f = joinSemgrep("bj", semgrep, labels)
    expect(f.map((x) => x.tp)).toEqual([true, false])
    expect(f[0].id).toBe("bj:BenchmarkTest00005:des-is-deprecated:40")
  })

  test("a finding whose CWE doesn't match its test's CWE is a false positive even on a real-vuln test", () => {
    const labels = parseBenchmarkLabels("BenchmarkTest00001,pathtraver,true,22\n")
    const f = joinSemgrep("bj", { results: [{ path: "BenchmarkTest00001.java", check_id: "a.b.no-direct-response-writer", start: { line: 9 }, extra: { metadata: { cwe: "CWE-79: XSS" } } }] }, labels)
    expect(f[0].tp).toBe(false)
  })

  test("split is by test case and deterministic for a seed", () => {
    const a = Array.from({ length: 200 }, (_, i) => splitOf(`BenchmarkTest${i}`, "s1"))
    expect(a).toEqual(Array.from({ length: 200 }, (_, i) => splitOf(`BenchmarkTest${i}`, "s1")))
    const train = a.filter((x) => x === "train").length
    expect(train).toBeGreaterThan(70)
    expect(train).toBeLessThan(130)
  })
})

const row = (o: Partial<VerdictRow>): VerdictRow => ({ id: Math.random().toString(), rule: "xss", model: "m", split: "train", tp: true, verdict: "keep", ...o })

describe("gates", () => {
  test("errored verdicts count as keep (fail-safe)", () => {
    const s = stats([row({ tp: false, verdict: "error" }), row({ tp: true, verdict: "error" })])
    expect(s.fpDropped).toBe(0)
    expect(s.tpKept).toBe(1)
  })

  test("a rule that drops even one true positive on train gets no gate", () => {
    const rows = [...Array(6)].map(() => row({ tp: true, verdict: "keep" })).concat([row({ tp: true, verdict: "drop" })], [...Array(6)].map(() => row({ tp: false, verdict: "drop" })))
    expect(chooseGates(rows)).toEqual([])
  })

  test("a rule with perfect TP retention and ≥50% FP removal gets a gate; small rules don't", () => {
    const good = [...Array(5)].map(() => row({ rule: "xss", tp: true })).concat([...Array(6)].map(() => row({ rule: "xss", tp: false, verdict: "drop" })))
    const tiny = [row({ rule: "ldap", tp: true }), row({ rule: "ldap", tp: false, verdict: "drop" })]
    const g = chooseGates([...good, ...tiny])
    expect(g.map((x) => x.rule)).toEqual(["xss"])
  })

  test("chooseGates refuses held-out rows", () => {
    expect(() => chooseGates([row({ split: "heldout" })])).toThrow()
  })

  test("scoreGates reports held-out retention with a Wilson lower bound", () => {
    const g = [{ rule: "xss", model: "m", train: stats([]) }]
    const held = [...Array(20)].map(() => row({ split: "heldout", tp: true })).concat([...Array(10)].map(() => row({ split: "heldout", tp: false, verdict: "drop" })))
    const [s] = scoreGates(g, held)
    expect(s.heldout_tp_retention).toBe(1)
    expect(s.heldout_fp_removal).toBe(1)
    expect(s.heldout_tp_retention_lower95).toBeCloseTo(wilsonLower(20, 20), 6)
    expect(s.heldout_tp_retention_lower95).toBeLessThan(1)
  })
})

describe("rule CWE overrides", () => {
  test("tainted-sql-string is SQL injection even though its metadata says CWE-704", () => {
    expect(parseCwes(["CWE-704: Incorrect Type Conversion or Cast"], "tainted-sql-string")).toEqual([89])
    expect(parseCwes(["CWE-704: x"], "some-other-rule")).toEqual([704])
  })
})

describe("parseVerdict", () => {
  test("Markdown and an answer label around a leading verdict are accepted", () => {
    expect(parseVerdict("# answer: **yes**")).toBe("yes")
    expect(parseVerdict("**No.** The query is parameterized.")).toBe("no")
    expect(parseVerdict("Verdict: yes")).toBe("yes")
    expect(parseVerdict("yes")).toBe("yes")
  })

  test("a verdict buried in prose is null, not the first yes/no (review f7fcffe7)", () => {
    expect(parseVerdict("The code has no sanitization, so yes")).toBeNull()
    expect(parseVerdict("There is no escaping here; yes, exploitable")).toBeNull()
    expect(parseVerdict("nothing conclusive")).toBeNull()
  })
})
