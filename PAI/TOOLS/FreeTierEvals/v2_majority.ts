#!/usr/bin/env bun
/**
 * v2_majority.ts — ISC-1.6 follow-up: does an aggregate of k grades meet the stability targets on disjoint grades?
 *
 * Merges the runs of several `threat_v2_grader.ts --dump` dirs per plan (needs 3k grades per plan). One
 * aggregate grade combines k grades: `--agg mean` averages the totals; `--agg majority` takes a per-item
 * majority and the median specificity_pts. Per plan it splits the grades into 3 disjoint groups of k
 * (every split when there are few, otherwise 2000 seeded random ones) and averages the range of the 3
 * aggregate totals and the PAI flip. The single-grade baseline uses 3 single grades from the same pool,
 * so both sides are ranges over 3 values.
 *
 * Usage: bun v2_majority.ts <dump_dir> [...] [--k 3] [--agg majority|mean]
 */
import { readdirSync, readFileSync } from "fs"
import { KEY, W_PAI, W_RECALL } from "./threat_v2_grader"

const argv = process.argv.slice(2)
const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined }
const K = Number(opt("--k") ?? 3)
const AGG = opt("--agg") ?? "majority"
const dirs = argv.filter((a, i) => !a.startsWith("--") && !["--k", "--agg"].includes(argv[i - 1]))
if (!dirs.length || !Number.isInteger(K) || K < 1 || !["majority", "mean"].includes(AGG)) { console.error("usage: bun v2_majority.ts <dump_dir> [...] [--k 3] [--agg majority|mean]"); process.exit(1) }
const GROUPS = 3, NEED = GROUPS * K, SAMPLES = 2000
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const flip = (vals: number[]) => { const c = new Map<number, number>(); for (const v of vals) c.set(v, (c.get(v) ?? 0) + 1); return 1 - Math.max(...c.values()) / vals.length }
const range = (xs: number[]) => Math.max(...xs) - Math.min(...xs)
const r2 = (x: number) => Math.round(x * 100) / 100
const PAI_N = KEY.filter((k) => k.pai).length

interface Grade { total: number; pai: number; spec: number; hit: Set<string> }
function aggregate(g: Grade[]): { total: number; pai: number } {
  if (AGG === "mean") return { total: mean(g.map((x) => x.total)), pai: mean(g.map((x) => x.pai)) }
  const hit = new Set(KEY.filter((k) => g.filter((x) => x.hit.has(k.id)).length * 2 > g.length).map((k) => k.id))
  const pai = KEY.filter((k) => k.pai && hit.has(k.id)).length
  return { total: W_RECALL * (hit.size / KEY.length) + median(g.map((x) => x.spec)) + W_PAI * (pai / PAI_N), pai }
}

/** Every split of 0..n-1 into n/k unordered groups of k. */
function allSplits(xs: number[]): number[][][] {
  if (!xs.length) return [[]]
  const [first, ...rest] = xs
  const pick = (from: number[], m: number): number[][] => m === 0 ? [[]] : from.flatMap((x, i) => pick(from.slice(i + 1), m - 1).map((c) => [x, ...c]))
  return pick(rest, K - 1).flatMap((c) => allSplits(rest.filter((x) => !c.includes(x))).map((p) => [[first, ...c], ...p]))
}
let seed = 1
const rand = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31 }
const shuffle = (xs: number[]) => { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]] } return a }
const splits = (n: number): number[][][] => {
  const idx = Array.from({ length: n }, (_, i) => i)
  if (n <= 9) return allSplits(idx)
  return Array.from({ length: SAMPLES }, () => { const s = shuffle(idx); return Array.from({ length: n / K }, (_, g) => s.slice(g * K, g * K + K)) })
}

const byPlan = new Map<string, Grade[]>()
for (const d of dirs) for (const f of readdirSync(d).filter((f) => f.endsWith(".v2.json"))) {
  const runs = JSON.parse(readFileSync(`${d}/${f}`, "utf8")).runs as { score: any; error?: string }[]
  for (const r of runs) {
    if (r.error || r.score.parse_error) continue
    const s = r.score
    byPlan.set(f, [...(byPlan.get(f) ?? []), { total: s.total, pai: s.pai_hits, spec: s.specificity_pts, hit: new Set(s.items.filter((i: any) => i.hit).map((i: any) => i.id)) }])
  }
}

const single = { range: [] as number[], pai: [] as number[] }, agg = { range: [] as number[], pai: [] as number[], max: [] as number[] }
for (const [f, all] of [...byPlan].sort()) {
  if (all.length < NEED) { console.log(`${f}: ${all.length} usable grades, need ${NEED}, skipped`); continue }
  const g = all.slice(0, NEED)
  const parts = splits(NEED).map((p) => p.slice(0, GROUPS).map((grp) => aggregate(grp.map((i) => g[i]))))
  const sets = g.flatMap((a, i) => g.slice(i + 1).flatMap((b, j) => g.slice(i + j + 2).map((c) => [a, b, c]))) // every set of 3 single grades
  const aR = parts.map((p) => range(p.map((a) => a.total))), aP = parts.map((p) => flip(p.map((a) => a.pai)))
  single.range.push(mean(sets.map((s) => range(s.map((x) => x.total))))); single.pai.push(mean(sets.map((s) => flip(s.map((x) => x.pai)))))
  agg.range.push(mean(aR)); agg.pai.push(mean(aP)); agg.max.push(Math.max(...aR))
  console.log(`${f.replace(/^threat_model_bench_[\dT-]+_/, "").replace(".v2.json", "").padEnd(32)} mean ${r2(mean(g.map((x) => x.total))).toFixed(2)}  3-single range ${r2(single.range.at(-1)!)}  ${AGG}-of-${K} range ${r2(mean(aR))} (worst ${r2(Math.max(...aR))})${AGG === "mean" ? "" : `  pai flip ${r2(mean(aP))}`}`)
}
// A mean of pai_hits is fractional, so exact-match flip means nothing there. Averaging cannot raise the
// single-grade PAI flip, so mean mode gates on that.
const medR = median(agg.range), paiF = AGG === "mean" ? mean(single.pai) : mean(agg.pai)
console.log(`\n=== ${AGG}-of-${K}, disjoint groups (${agg.range.length} plans) ===`)
console.log(`single grade (sets of 3): median range ${r2(median(single.range))}, PAI flip ${r2(mean(single.pai))}`)
console.log(`${AGG}-of-${K}: median range ${r2(medR)} (target <= 0.3) → ${medR <= 0.3 ? "PASS" : "FAIL"}, PAI flip ${r2(paiF)}${AGG === "mean" ? " (single-grade; a mean only lowers it)" : ""} (target < 0.10) → ${paiF < 0.1 ? "PASS" : "FAIL"}`)
console.log(`worst split range per plan: median ${r2(median(agg.max))}, max ${r2(Math.max(...agg.max))}`)
process.exit(medR <= 0.3 && paiF < 0.1 ? 0 : 1)
