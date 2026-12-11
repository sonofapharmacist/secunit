#!/usr/bin/env bun
/**
 * v2_agreement.ts — ISC-1.6: grader stability under v2, over `threat_v2_grader.ts --n 5 --dump` output.
 *
 * Pass: PAI flip rate < 0.10 and median per-plan total range <= 0.3. "PAI flip" uses the v1 study's
 * definition so the numbers compare: per plan, the share of grades whose pai_hits differs from its mode.
 * Also reports per-item flip rates and how much rejected quotes contribute.
 *
 * Usage: bun v2_agreement.ts <dump_dir>
 */
import { readdirSync, readFileSync } from "fs"

const dir = process.argv[2]
if (!dir) { console.error("usage: bun v2_agreement.ts <dump_dir>"); process.exit(1) }
const flip = (vals: (string | number)[]) => {
  const c = new Map<string, number>()
  for (const v of vals) c.set(String(v), (c.get(String(v)) ?? 0) + 1)
  return 1 - Math.max(...c.values()) / vals.length
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }
const r2 = (x: number) => Math.round(x * 100) / 100
const r3 = (x: number) => Math.round(x * 1000) / 1000

const ranges: number[] = [], paiFlips: number[] = [], itemFlips: number[] = [], rangesNoReject: number[] = []
const byItem = new Map<string, number[]>()
let rejected = 0, grades = 0, errors = 0
for (const f of readdirSync(dir).filter((f) => f.endsWith(".v2.json")).sort()) {
  const runs = JSON.parse(readFileSync(`${dir}/${f}`, "utf8")).runs as { score: any; error?: string }[]
  const ok = runs.filter((r) => !r.error && !r.score.parse_error)
  errors += runs.length - ok.length
  if (ok.length < 2) { console.log(`${f}: only ${ok.length} usable grades, skipped`); continue }
  const totals = ok.map((r) => r.score.total)
  ranges.push(Math.max(...totals) - Math.min(...totals))
  paiFlips.push(flip(ok.map((r) => r.score.pai_hits)))
  // Same plan, counting a claimed-but-rejected hit as a hit: how much of the range is quote rejection?
  const lenient = ok.map((r) => r.score.items.filter((i: any) => i.claimed).length)
  rangesNoReject.push(Math.max(...lenient) - Math.min(...lenient))
  const ids: string[] = ok[0].score.items.map((i: any) => i.id)
  for (const id of ids) {
    const fr = flip(ok.map((r) => r.score.items.find((i: any) => i.id === id)?.hit ? 1 : 0))
    itemFlips.push(fr)
    byItem.set(id, [...(byItem.get(id) ?? []), fr])
  }
  rejected += ok.reduce((s, r) => s + r.score.rejected_quotes, 0)
  grades += ok.length
  console.log(`${f.replace(/^threat_model_bench_[\dT-]+_/, "").replace(".v2.json", "").padEnd(32)} totals ${totals.map(r2).join(" ")}  range ${r2(Math.max(...totals) - Math.min(...totals))}  hits ${ok.map((r) => r.score.hits).join(",")}  pai ${ok.map((r) => r.score.pai_hits).join(",")}  rej ${ok.map((r) => r.score.rejected_quotes).join(",")}`)
}
const medRange = median(ranges), paiFlip = paiFlips.reduce((a, b) => a + b, 0) / paiFlips.length
console.log(`\n=== ISC-1.6 (v2) ===`)
console.log(`plans ${ranges.length}, grades ${grades}, grader errors ${errors}`)
console.log(`median total range: ${r2(medRange)} (target <= 0.3) → ${medRange <= 0.3 ? "PASS" : "FAIL"}   [v1 baseline 1.33]`)
console.log(`PAI flip rate:      ${r3(paiFlip)} (target < 0.10) → ${paiFlip < 0.1 ? "PASS" : "FAIL"}   [v1 baseline 0.293]`)
console.log(`per-item flip rate: mean ${r3(itemFlips.reduce((a, b) => a + b, 0) / itemFlips.length)}, median ${r3(median(itemFlips))}`)
console.log(`rejected quotes:    ${rejected} across ${grades} grades (${r2(rejected / grades)} per grade)`)
console.log(`median range in claimed-hit count (ignores quote rejection): ${median(rangesNoReject)} hits`)
console.log(`per-item mean flip:`)
for (const [id, v] of [...byItem].sort()) console.log(`  ${id} ${r3(v.reduce((a, b) => a + b, 0) / v.length)}`)
process.exit(medRange <= 0.3 && paiFlip < 0.1 ? 0 : 1)
