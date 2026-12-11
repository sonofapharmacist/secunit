#!/usr/bin/env bun
/**
 * v2_isc15.ts — ISC-1.5 / ISC-2.2: grade a batch of Tier-0 bench runs under the locked v2 scale.
 *
 * Takes the threat_model_bench result files for the given slots written at or after <started_utc>,
 * gives each plan one v2 grade (V2_CALLS calls), and reports per slot the median and IQR of grade
 * totals. ISC-1.5 passes when at least one pair of slots has non-overlapping IQRs (Q3 of one below
 * Q1 of the other). Quartiles: linear interpolation between order statistics. ISC-2.2 (anti) fails
 * when the Tier-0 base hit rate on the key (mean hits / key items) is >= 0.6.
 *
 * Grades already in <out_dir>/grades/ are reused, so a rerun only grades what's missing.
 *
 * Usage: bun v2_isc15.ts <out_dir> --since <YYYY-MM-DDTHH-MM-SS> --slots opus48,kimiK26,longcat2,or_grok47
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { isTruncated } from "./threat_model_bench"
import { gradeV2, KEY, SCALE_VERSION, V2_CALLS, V2_EFFORT, type V2Grade } from "./threat_v2_grader"

const argv = process.argv.slice(2)
const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined }
const out = argv[0], since = opt("--since"), slots = opt("--slots")?.split(",")
if (!out || out.startsWith("--") || !since || !slots?.length) { console.error("usage: bun v2_isc15.ts <out_dir> --since <ts> --slots a,b,c"); process.exit(1) }
const RESULTS = join(import.meta.dir, "threat_model_bench_results")
const GRADES = join(out, "grades")
mkdirSync(GRADES, { recursive: true })

const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b), p = (s.length - 1) * q, lo = Math.floor(p)
  return s[lo] + (s[Math.min(lo + 1, s.length - 1)] - s[lo]) * (p - lo)
}
const r2 = (x: number) => Math.round(x * 100) / 100

interface Row { slot: string; file: string; grade: V2Grade | null; why?: string }
const rows: Row[] = []
for (const slot of slots) {
  const files = readdirSync(RESULTS)
    .filter((f) => f.endsWith(`_${slot}.json`) && f.replace(/^threat_model_bench_/, "").slice(0, 19) >= since)
    .sort()
  for (const f of files) {
    const result = JSON.parse(readFileSync(join(RESULTS, f), "utf8"))
    const plan: string = result.plan_or_audit?.text ?? ""
    const stop = result.routing?.stop_reason ?? result.plan_or_audit?.routing?.stop_reason
    if (isTruncated(stop)) { rows.push({ slot, file: f, grade: null, why: `plan truncated (stop_reason=${stop})` }); continue }
    const cached = join(GRADES, f.replace(/\.json$/, ".v2.json"))
    if (existsSync(cached)) { rows.push({ slot, file: f, grade: JSON.parse(readFileSync(cached, "utf8")).grade }); continue }
    if (plan.length < 200) { rows.push({ slot, file: f, grade: null, why: `no usable plan (${plan.length} chars)` }); continue }
    const { grade, runs } = await gradeV2(plan)
    writeFileSync(cached, JSON.stringify({ source: f, scale: SCALE_VERSION, calls: V2_CALLS, effort: V2_EFFORT, grade, runs }, null, 2))
    rows.push({ slot, file: f, grade })
    console.error(`graded ${f}: ${grade.total ?? grade.error}`)
  }
}

const bySlot = new Map<string, number[]>()
let hitSum = 0, hitN = 0
for (const r of rows) {
  if (!r.grade || r.grade.total === null) { console.log(`UNGRADED ${r.file}: ${r.why ?? r.grade?.error}`); continue }
  bySlot.set(r.slot, [...(bySlot.get(r.slot) ?? []), r.grade.total])
  hitSum += r.grade.hits; hitN++
}
const stats = slots.map((s) => {
  const t = bySlot.get(s) ?? []
  return { slot: s, n: t.length, totals: t, median: t.length ? quantile(t, 0.5) : NaN, q1: t.length ? quantile(t, 0.25) : NaN, q3: t.length ? quantile(t, 0.75) : NaN }
})
console.log(`\n=== ISC-1.5 (scale ${SCALE_VERSION}, one grade = mean of ${V2_CALLS} ${V2_EFFORT} calls) ===`)
for (const s of [...stats].sort((a, b) => b.median - a.median))
  console.log(`${s.slot.padEnd(12)} n=${s.n}  median ${r2(s.median)}  IQR [${r2(s.q1)}, ${r2(s.q3)}]  totals ${s.totals.map(r2).join(" ")}`)
const pairs: string[] = []
for (const a of stats) for (const b of stats) if (a.n >= 5 && b.n >= 5 && a.q3 < b.q1) pairs.push(`${b.slot} > ${a.slot} (Q1 ${r2(b.q1)} > Q3 ${r2(a.q3)})`)
const short = stats.filter((s) => s.n < 5).map((s) => `${s.slot} (${s.n})`)
console.log(`separated pairs: ${pairs.length ? pairs.join("; ") : "none"}`)
if (short.length) console.log(`slots with fewer than 5 graded runs: ${short.join(", ")}`)
const isc15 = pairs.length > 0 && !short.length
console.log(`ISC-1.5: ${isc15 ? "PASS" : short.length ? "INCOMPLETE" : "FAIL"}`)
const base = hitSum / (hitN * KEY.length)
console.log(`ISC-2.2 (anti): Tier-0 base hit rate ${r2(base)} over ${hitN} grades (fails at >= 0.6) → ${base < 0.6 ? "PASS" : "FAIL"}`)
writeFileSync(join(out, "isc15.json"), JSON.stringify({ scale: SCALE_VERSION, since, stats, pairs, base_hit_rate: base, rows }, null, 2))
process.exit(isc15 && base < 0.6 ? 0 : 1)
