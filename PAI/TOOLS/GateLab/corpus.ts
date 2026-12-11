/**
 * GateLab corpus loading: join SAST findings to ground-truth labels, and split by test case.
 * ISA: MEMORY/WORK/20261003-215153_ubullm-night-shift-build (F4, ISC-15/16).
 */
import { createHash } from "crypto"

export interface Finding {
  id: string // stable: <corpus>:<test>:<rule>:<line>
  corpus: string
  test: string
  rule: string
  message: string
  cwes: number[]
  line: number
  path: string
  tp: boolean // test is a real vuln AND a finding CWE matches the test CWE (after normalization)
}

/**
 * Semgrep and the OWASP Benchmark disagree on some CWE ids for the same weakness.
 * DES/DESede: Semgrep says CWE-326 (inadequate strength), the Benchmark's crypto tests say CWE-327.
 * Without this, 301 crypto findings score as false positives (spike S1).
 */
export const CWE_EQUIV: Record<number, number> = { 326: 327 }
export const normCwe = (c: number) => CWE_EQUIV[c] ?? c

/**
 * Rules whose own metadata names the wrong CWE. `tainted-sql-string` (python) reports
 * "user input used to manually construct a SQL string" but is tagged CWE-704 (type conversion).
 */
export const RULE_CWE_OVERRIDE: Record<string, number[]> = { "tainted-sql-string": [89] }

/**
 * The judge's yes/no, or null when the reply doesn't open with one. Markdown and an "answer:"/"verdict:"
 * label are stripped first ("# answer: **yes**" → yes). A verdict buried in prose ("has no sanitization,
 * so yes") is null, not the first yes/no it contains; the caller retries rather than mislabel.
 */
export function parseVerdict(reply: string): "yes" | "no" | null {
  const s = reply.toLowerCase().replace(/[#*_`>]/g, " ").trim().replace(/^(?:final\s+)?(?:answer|verdict)\s*[:\-]\s*/, "")
  return (s.match(/^(yes|no)\b/)?.[1] as "yes" | "no" | undefined) ?? null
}

export function parseCwes(raw: unknown, rule?: string): number[] {
  if (rule && RULE_CWE_OVERRIDE[rule]) return RULE_CWE_OVERRIDE[rule]
  const list = Array.isArray(raw) ? raw : raw == null ? [] : [raw]
  return list.map((c) => Number(String(c).match(/CWE-(\d+)/)?.[1])).filter((n) => Number.isFinite(n) && n > 0).map(normCwe)
}

/** expectedresults CSV → test name → {real, cwe}. */
export function parseBenchmarkLabels(csv: string): Map<string, { real: boolean; cwe: number; category: string }> {
  const out = new Map<string, { real: boolean; cwe: number; category: string }>()
  for (const line of csv.split("\n")) {
    const [name, category, real, cwe] = line.split(",").map((s) => s.trim())
    if (!name?.startsWith("BenchmarkTest")) continue
    out.set(name, { real: real === "true", cwe: normCwe(Number(cwe)), category })
  }
  return out
}

export function joinSemgrep(corpus: string, semgrep: { results: any[] }, labels: Map<string, { real: boolean; cwe: number }>): Finding[] {
  const out: Finding[] = []
  const seen = new Set<string>()
  for (const r of semgrep.results) {
    const file = String(r.path).split("/").pop() ?? ""
    const test = file.replace(/\.java$/, "")
    const t = labels.get(test)
    if (!t) continue
    const rule = String(r.check_id).split(".").pop() ?? String(r.check_id)
    const line = Number(r.start?.line ?? 0)
    const id = `${corpus}:${test}:${rule}:${line}`
    if (seen.has(id)) continue
    seen.add(id)
    const cwes = parseCwes(r.extra?.metadata?.cwe, rule)
    out.push({ id, corpus, test, rule, message: String(r.extra?.message ?? "").slice(0, 300), cwes, line, path: String(r.path), tp: t.real && cwes.includes(t.cwe) })
  }
  return out
}

/**
 * Deterministic split by TEST CASE (not by finding), so one test's findings never straddle train and held-out.
 * sha256(seed + test) — no RNG state, reproducible from the seed alone.
 */
export function splitOf(test: string, seed: string): "train" | "heldout" {
  const h = createHash("sha256").update(`${seed}:${test}`).digest()
  return h[0] % 2 === 0 ? "train" : "heldout"
}
