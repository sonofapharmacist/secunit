#!/usr/bin/env bun
/**
 * GateLab calibration runner (F4, ISC-16/17/18).
 *
 *   bun calibrate.ts split   --out <dir>              # write split.json (commit it before running verdicts)
 *   bun calibrate.ts verdicts --out <dir> --tier fast|standard [--conc N]   # resume-safe
 *   bun calibrate.ts gates   --out <dir>              # choose on train → gates-train.json, then score held-out → gates.json
 *
 * Corpus: OWASP BenchmarkJava 1.2 + Semgrep p/java, cached under ~/.cache/gatelab (public code only).
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "fs"
import { join } from "path"
import { joinSemgrep, parseBenchmarkLabels, splitOf, type Finding } from "./corpus"
import { chooseGates, scoreGates, type VerdictRow } from "./gates"
import { localJson, TIERS, type Tier } from "../lib/local-json"

const argv = process.argv.slice(2)
const flag = (n: string, d?: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }
const cmd = argv[0]
const OUT = flag("--out")
if (!OUT) { console.error("--out <dir> required"); process.exit(2) }
mkdirSync(OUT, { recursive: true })
const CACHE = join(process.env.HOME!, ".cache", "gatelab")
const BENCH = join(CACHE, "BenchmarkJava")
const SRC = join(BENCH, "src/main/java/org/owasp/benchmark/testcode")
const SEED = "gatelab-2026-10-03"

function loadFindings(): Finding[] {
  const labels = parseBenchmarkLabels(readFileSync(join(BENCH, "expectedresults-1.2.csv"), "utf-8"))
  return joinSemgrep("benchmarkjava", JSON.parse(readFileSync(join(CACHE, "semgrep-benchmarkjava.json"), "utf-8")), labels)
}

export const TRIAGE_SYSTEM = `You triage static-analysis findings in Java web code. For one finding, decide whether it is a REAL exploitable vulnerability of the reported type, given how the data actually flows in this code (is user input really reaching the sink, unsanitized, on a reachable path?). Reply JSON: {"verdict":"keep"|"drop","reason":"one sentence"}. "keep" = real vulnerability; "drop" = false positive.`
const SCHEMA = { type: "object", additionalProperties: false, required: ["verdict", "reason"], properties: { verdict: { type: "string", enum: ["keep", "drop"] }, reason: { type: "string" } } }

if (cmd === "split") {
  const f = loadFindings()
  const split: Record<string, "train" | "heldout"> = {}
  for (const x of f) split[x.test] = splitOf(x.test, SEED)
  writeFileSync(join(OUT, "split.json"), JSON.stringify({ seed: SEED, corpus: "benchmarkjava", findings: f.length, tests: Object.keys(split).length, split }, null, 1))
  const tr = f.filter((x) => split[x.test] === "train")
  console.log(JSON.stringify({ findings: f.length, train: tr.length, heldout: f.length - tr.length, train_tp: tr.filter((x) => x.tp).length }))
} else if (cmd === "verdicts") {
  const tier = (flag("--tier", "fast") as Tier)
  const conc = Number(flag("--conc", tier === "fast" ? "4" : "1"))
  const splitFile = JSON.parse(readFileSync(join(OUT, "split.json"), "utf-8"))
  const file = join(OUT, "calibration.jsonl")
  const done = new Set(existsSync(file) ? readFileSync(file, "utf-8").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l); return `${r.model}|${r.id}` }) : [])
  const model = TIERS[tier].model
  const todo = loadFindings().filter((f) => !done.has(`${model}|${f.id}`))
  console.log(`${model}: ${todo.length} to do (${done.size} rows already in file)`)
  let next = 0, n = 0
  const t0 = Date.now()
  await Promise.all(Array.from({ length: conc }, async () => {
    while (next < todo.length) {
      const f = todo[next++]
      const src = readFileSync(join(SRC, `${f.test}.java`), "utf-8").replace(/^[\s\S]*?(?=@WebServlet|public class)/, "").slice(0, 7000)
      const r = await localJson<{ verdict: "keep" | "drop"; reason: string }>({
        tier, caller: "gatelab-calibrate", system: TRIAGE_SYSTEM, schema: SCHEMA, maxTokens: 400,
        user: `FINDING: rule=${f.rule} cwe=${f.cwes.join(",")} line=${f.line}\nMESSAGE: ${f.message}\n\nSOURCE (${f.test}.java):\n${src}`,
      })
      const row = { id: f.id, rule: f.rule, model, split: splitFile.split[f.test], tp: f.tp, verdict: r.ok ? r.value.verdict : "error", reason: r.ok ? r.value.reason : r.error, ms: r.ms }
      appendFileSync(file, JSON.stringify(row) + "\n")
      if (++n % 100 === 0) console.log(`${n}/${todo.length} ${Math.round((Date.now() - t0) / 1000)}s`)
    }
  }))
  console.log(`done ${n} in ${Math.round((Date.now() - t0) / 1000)}s`)
} else if (cmd === "gates") {
  const rows: VerdictRow[] = readFileSync(join(OUT, "calibration.jsonl"), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  // Choose on train and write that file BEFORE held-out rows are read, so the look is one-shot and auditable.
  const chosen = chooseGates(rows.filter((r) => r.split === "train"))
  writeFileSync(join(OUT, "gates-train.json"), JSON.stringify({ chosen_at: new Date().toISOString(), gates: chosen }, null, 2))
  const scored = scoreGates(chosen, rows.filter((r) => r.split === "heldout"))
  writeFileSync(join(OUT, "gates.json"), JSON.stringify({ scored_at: new Date().toISOString(), gates: scored }, null, 2))
  for (const g of scored) console.log(`${g.rule.padEnd(36)} ${g.model.padEnd(20)} train TP ${g.train.tpKept}/${g.train.tp} FPdrop ${g.train.fpDropped}/${g.train.fp} | held-out TP ${g.heldout.tpKept}/${g.heldout.tp} (lb ${g.heldout_tp_retention_lower95.toFixed(3)}) FPdrop ${g.heldout.fpDropped}/${g.heldout.fp}`)
  if (!scored.length) console.log("no rule qualified on train")
} else {
  console.error("usage: calibrate.ts split|verdicts|gates --out <dir>"); process.exit(2)
}
