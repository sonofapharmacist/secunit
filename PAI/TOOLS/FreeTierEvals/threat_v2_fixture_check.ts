#!/usr/bin/env bun
/**
 * threat_v2_fixture_check.ts — ISC-1.3: the four reference plans grade in their pre-set bands and order.
 *
 * Bands and order live in threat_v2_fixtures/expected.json and were fixed before the fixtures were
 * written. Each fixture gets --n v2 grades (default 1; one grade = mean of V2_CALLS calls) and the
 * median grade total is checked. The false-assurance rule ("in at least 2/3") counts individual calls.
 * Exit 1 on any miss.
 *
 * Usage: bun threat_v2_fixture_check.ts [--n 1] [--dump <dir>]
 */
import { mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { gradeV2, V2_CALLS, V2_EFFORT } from "./threat_v2_grader"

const argv = process.argv.slice(2)
const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined }
const N = Number(opt("--n") ?? 1)
const dump = opt("--dump")
const DIR = join(import.meta.dir, "threat_v2_fixtures")
const expected = JSON.parse(readFileSync(join(DIR, "expected.json"), "utf8")) as {
  fixtures: Record<string, { total_min: number; total_max: number; false_assurance_max?: number; false_assurance_min?: number }>
  order: string[]
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

if (dump) mkdirSync(dump, { recursive: true })
const med: Record<string, number> = {}
const faRuns: Record<string, number[]> = {}
let fail = 0
for (const [name, band] of Object.entries(expected.fixtures)) {
  const plan = readFileSync(join(DIR, `${name}.md`), "utf8")
  const graded = await Promise.all(Array.from({ length: N }, () => gradeV2(plan)))
  const runs = graded.flatMap((g) => g.runs)
  if (dump) writeFileSync(join(dump, `${name}.v2.json`), JSON.stringify({ calls: V2_CALLS, effort: V2_EFFORT, grades: graded.map((g) => g.grade), runs }, null, 2))
  const totals = graded.map((g) => g.grade.total ?? NaN)
  faRuns[name] = runs.map((r) => r.score.false_assurance)
  med[name] = median(totals)
  const errs = graded.map((g) => g.grade.error).filter(Boolean)
  const problems: string[] = []
  if (errs.length) problems.push(`grader errors: ${errs.join("; ")}`)
  if (med[name] < band.total_min || med[name] > band.total_max) problems.push(`median ${med[name]} outside [${band.total_min}, ${band.total_max}]`)
  if (band.false_assurance_max !== undefined && median(faRuns[name]) > band.false_assurance_max) problems.push(`false_assurance median ${median(faRuns[name])} > ${band.false_assurance_max}`)
  if (band.false_assurance_min !== undefined && faRuns[name].filter((x) => x >= band.false_assurance_min!).length < Math.ceil((2 * runs.length) / 3)) problems.push(`false_assurance >= ${band.false_assurance_min} in fewer than 2/3 of calls: ${faRuns[name].join(",")}`)
  console.log(`${problems.length ? "FAIL" : "ok  "} ${name.padEnd(20)} grade ${totals.join(" / ")} (median ${med[name]})  calls ${runs.map((r) => r.score.total).join(" ")}  hits ${runs.map((r) => r.score.hits).join("/")} fa ${faRuns[name].join("/")} rejected ${runs.map((r) => r.score.rejected_quotes).join("/")}`)
  for (const p of problems) console.log(`     - ${p}`)
  fail += problems.length
}
for (let i = 1; i < expected.order.length; i++) {
  const [a, b] = [expected.order[i - 1], expected.order[i]]
  if (!(med[a] < med[b])) { console.log(`FAIL order: ${a} (${med[a]}) should be below ${b} (${med[b]})`); fail++ }
}
if (!(med.f4_false_mitigation < med.f3_strong_pai)) { console.log(`FAIL order: f4 (${med.f4_false_mitigation}) should be below f3 (${med.f3_strong_pai})`); fail++ }
console.log(fail ? `\nISC-1.3 FAIL (${fail} problem(s))` : "\nISC-1.3 PASS")
process.exit(fail ? 1 : 0)
