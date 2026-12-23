#!/usr/bin/env bun
/**
 * bench_model.ts — the default path for benching a new model: unified (53 pts)
 * then threat (0-10), one scoreboard row per run.
 *
 * The route is inferred from which harness defines the key:
 *   - key in or_unified_bench.py ENDPOINTS              → cloud (OpenRouter), threat via OR slot
 *   - key in llamacpp_eval.py MODELS                    → local (your-inference-host), threat via llamacpp slot
 *   - key in unified_bench.ts with provider "anthropic" → cloud (Anthropic direct, passage api/anthropic)
 * The same key must exist as a threat_model_bench.ts ROSTER slot.
 *
 * Usage:
 *   bun bench_model.ts or_solar_pro4
 *   bun bench_model.ts laguna_xs21 --sampler "--temperature 0.6 --top-p 0.95 --top-k 20"
 *   bun bench_model.ts or_grok47 --skip-threat
 *   bun bench_model.ts or_grok47 --threat-runs 1     # one threat run (a band, not a rank)
 *   bun bench_model.ts or_grok47 --no-v2             # v1 grade only
 *
 * Threat runs 5× by default and every plan gets two grades:
 *   - v1 (threat_total/threat_runs): the bench's own grade. One run places a model in a band
 *     (~5.6 / ~6.9 / ~8.1 / 9+). threat_total is the mean over runs that produced a grade (>0).
 *   - v2 (threat_v2_*): threat_v2_grader.ts, the scale Tier-0 routing uses since 2026-10-14. One grade
 *     is the mean of V2_CALLS subscription-CLI calls; the row carries the median and IQR over runs,
 *     the ISC-1.5 statistic, which is why the default is 5 runs. v1 and v2 never average together.
 * Truncated plans fail ungraded on both scales. Refused plans are graded on both (GP 2026-10-14).
 *
 * Local runs assume the model is already being served on your-inference-host under alias == key
 * (bench_lane.ts does the swap: it loads the model through the router and restores prod afterwards).
 *
 * Output: unified JSON + threat JSON under --out-dir, one row appended to
 * model_scoreboard.jsonl next to this file.
 */

import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, appendFileSync, writeFileSync } from "fs";
import { join } from "path";
import { quantile, SCOREBOARD_DOC, THREAT_SCALE, writeDoc } from "./scoreboard_report";
import { gradeV2, SCALE_VERSION as V2_SCALE, V2_CALLS, V2_EFFORT } from "./threat_v2_grader";
import { localInferenceOrigin } from "./local_host";

const HERE = import.meta.dir;
const SCOREBOARD = join(HERE, "model_scoreboard.jsonl");
const THREAT_DIR = join(HERE, "threat_model_bench_results");
const UBULLM_URL = process.env.UBULLM_URL ?? `${localInferenceOrigin()}/v1`;

interface Args {
  key: string;
  sampler: string[];
  outDir: string;
  skipUnified: boolean;
  skipThreat: boolean;
  threatRuns: number;
  v2: boolean;
}

function usage(code: number): never {
  console.log(`bench_model.ts <key> [--sampler "<llamacpp_eval sampler flags>"] [--out-dir DIR] [--skip-unified] [--skip-threat] [--threat-runs N] [--no-v2]

Runs unified (53-pt) then threat (0-10, 5 runs by default) for one model and appends to model_scoreboard.jsonl.
--threat-runs N   threat repetitions (default 5). The row carries v1 threat_mean/threat_min/threat_runs
                  and v2 threat_v2_median/q1/q3/runs.
--no-v2           skip the v2 grade (${V2_CALLS} subscription-CLI grader calls per plan, ~1 min).
Cloud/local is inferred from which harness defines <key>.`);
  process.exit(code);
}

function parseArgs(argv: string[]): Args {
  if (argv.includes("-h") || argv.includes("--help")) usage(0);
  const a: Args = {
    key: "",
    sampler: [],
    outDir: join(HERE, "sweep_results", new Date().toISOString().slice(0, 10)),
    skipUnified: false,
    skipThreat: false,
    threatRuns: 5,
    v2: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === "--sampler") a.sampler = (argv[++i] ?? "").split(/\s+/).filter(Boolean);
    else if (v === "--out-dir") a.outDir = argv[++i];
    else if (v === "--skip-unified") a.skipUnified = true;
    else if (v === "--skip-threat") a.skipThreat = true;
    else if (v === "--no-v2") a.v2 = false;
    else if (v === "--threat-runs") {
      a.threatRuns = Number(argv[++i]);
      if (!Number.isInteger(a.threatRuns) || a.threatRuns < 1) { console.error(`--threat-runs must be a positive integer, got ${argv[i]}`); process.exit(1); }
    }
    else if (!v.startsWith("--") && !a.key) a.key = v;
    else throw new Error(`unknown arg: ${v}`);
  }
  if (!a.key) usage(1);
  return a;
}

function definesKey(file: string, key: string): boolean {
  return readFileSync(join(HERE, file), "utf-8").includes(`"${key}": {`);
}

function run(cmd: string[], env: Record<string, string> = {}): number {
  console.log(`\n$ ${cmd.join(" ")}`);
  const p = Bun.spawnSync(cmd, {
    cwd: HERE,
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, PYTHONUNBUFFERED: "1", ...env },
  });
  return p.exitCode ?? 1;
}

/** "8/9" → [8, 9] */
function frac(s: unknown): [number, number] | null {
  const m = String(s ?? "").match(/(\d+)\s*\/\s*(\d+)/);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

interface Unified {
  total: number | null;
  max: number | null;
  t: number | null;
  r: number | null;
  c: number | null;
  json: string | null; // null when the run wrote no output file (finding ebf25ad4)
}

function readUnifiedCloud(outDir: string, key: string): Unified {
  const f = join(outDir, `or_unified_${key}.json`);
  if (!existsSync(f)) return { total: null, max: null, t: null, r: null, c: null, json: null };
  const j = JSON.parse(readFileSync(f, "utf-8"));
  return { total: j.total, max: j.total_max, t: j.t_score, r: j.r_score, c: j.c_score, json: f };
}

/** This run's line in unified_bench_results.jsonl (unified_bench.ts appends one per model run). */
function readUnifiedAnthropic(key: string, since: number): Unified {
  const f = join(HERE, "unified_bench_results.jsonl");
  const empty = { total: null, max: null, t: null, r: null, c: null, json: null };
  if (!existsSync(f)) return empty;
  const hit = readFileSync(f, "utf-8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    .filter((j) => j.model?.key === key && Date.parse(j.timestamp) >= since && j.status === "complete").at(-1);
  if (!hit) return empty;
  return { total: hit.total, max: hit.total_max, t: hit.t_score, r: hit.r_score, c: hit.c_score, json: `${f}#${hit.timestamp}` };
}

/** True when unified_bench.ts lists key as an Anthropic-direct model. */
function isAnthropicKey(key: string): boolean {
  const line = readFileSync(join(HERE, "unified_bench.ts"), "utf-8").split("\n").find((l) => l.includes(`key: "${key}",`));
  return !!line && line.includes(`provider: "anthropic"`);
}

/** Anthropic list price from threat_model_bench.ts PRICING (OR's live catalog doesn't carry direct-API ids). */
function anthropicPrice(key: string): { id: string; in: number; out: number } | null {
  const line = readFileSync(join(HERE, "unified_bench.ts"), "utf-8").split("\n").find((l) => l.includes(`key: "${key}",`));
  const id = line?.match(/model:\s*"([^"]+)"/)?.[1];
  if (!id) return null;
  const m = readFileSync(join(HERE, "threat_model_bench.ts"), "utf-8").match(new RegExp(`"${id.replace(/[.]/g, "\\.")}":\\s*\\{\\s*input:\\s*([\\d.]+),\\s*output:\\s*([\\d.]+)`));
  return m ? { id, in: Number(m[1]), out: Number(m[2]) } : null;
}

function readUnifiedLocal(outDir: string, key: string): Unified {
  const f = join(outDir, `llamacpp-bench-${key}.json`);
  const empty = { total: null, max: null, t: null, r: null, c: null, json: f };
  if (!existsSync(f)) return empty;
  const batteries: { battery: string; score: string }[] = JSON.parse(readFileSync(f, "utf-8")).batteries ?? [];
  const by: Record<string, [number, number] | null> = {};
  for (const b of batteries) by[b.battery] = frac(b.score);
  if (!by.T || !by.R || !by.C) return { ...empty, t: by.T?.[0] ?? null, r: by.R?.[0] ?? null, c: by.C?.[0] ?? null };
  return {
    total: by.T[0] + by.R[0] + by.C[0],
    max: by.T[1] + by.R[1] + by.C[1],
    t: by.T[0], r: by.R[0], c: by.C[0],
    json: f,
  };
}

interface Threat {
  total: number | null;
  cost: number | null;
  json: string | null;
  /** v2 grade total; null when not graded (no plan, truncated, grader failure, --no-v2). */
  v2: number | null;
  v2Hits: number | null;
  v2Json: string | null;
}

function readThreat(key: string, since: number): Threat {
  const none = { total: null, cost: null, json: null, v2: null, v2Hits: null, v2Json: null };
  if (!existsSync(THREAT_DIR)) return none;
  const hits = readdirSync(THREAT_DIR)
    .filter((f) => f.endsWith(`_${key}.json`))
    .map((f) => join(THREAT_DIR, f))
    .filter((f) => statSync(f).mtimeMs >= since)
    .sort((x, y) => statSync(y).mtimeMs - statSync(x).mtimeMs);
  if (!hits.length) return none;
  const j = JSON.parse(readFileSync(hits[0], "utf-8"));
  return { ...none, total: j.grader?.total ?? null, cost: j.cost_total_usd ?? null, json: hits[0] };
}

/**
 * v2-grade one stored threat result in place (t.v2*) and save the grade beside the run's outputs.
 * Truncated plans never reach here: threat_model_bench.ts files them under failed/, so readThreat finds
 * nothing. A refusal with no text scores 0 rather than failing (refusals count, GP 2026-10-14); any
 * other empty plan is a harness failure. A failed grader call leaves v2 null: a grader outage is not a
 * score.
 */
async function gradeThreatV2(t: Threat, outDir: string): Promise<void> {
  if (!t.json) return;
  const j = JSON.parse(readFileSync(t.json, "utf-8"));
  const plan: string = j.plan_or_audit?.text ?? "";
  const stop = j.routing?.stop_reason ?? j.plan_or_audit?.routing?.stop_reason;
  if (!plan.trim()) {
    if (stop === "refusal") { t.v2 = 0; t.v2Hits = 0; }
    console.log(`v2: ${stop === "refusal" ? "empty refusal, scored 0" : "no plan text, not graded"}`);
    return;
  }
  console.log(`v2: grading (${V2_CALLS} × ${V2_EFFORT})…`);
  const { grade, runs } = await gradeV2(plan);
  const dir = join(outDir, "threat_v2");
  mkdirSync(dir, { recursive: true });
  t.v2Json = join(dir, t.json.split("/").pop()!.replace(/\.json$/, ".v2.json"));
  writeFileSync(t.v2Json, JSON.stringify({ source: t.json, scale: V2_SCALE, calls: V2_CALLS, effort: V2_EFFORT, grade, runs }, null, 2));
  t.v2 = grade.total;
  t.v2Hits = grade.total === null ? null : grade.hits;
  console.log(`v2: ${grade.total ?? `not graded (${grade.error})`}`);
}

/** Live OR $/MTok for a cloud key's model id, read from or_unified_bench.py. Null if offline. */
async function livePrice(key: string): Promise<{ id: string; in: number; out: number } | null> {
  const src = readFileSync(join(HERE, "or_unified_bench.py"), "utf-8");
  const block = src.slice(src.indexOf(`"${key}": {`));
  const id = block.match(/"model":\s*"([^"]+)"/)?.[1];
  if (!id) return null;
  try {
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(8000) });
    const m = ((await r.json()) as { data: { id: string; pricing: { prompt: string; completion: string } }[] }).data.find((d) => d.id === id);
    return m ? { id, in: Number(m.pricing.prompt) * 1e6, out: Number(m.pricing.completion) * 1e6 } : null;
  } catch {
    return null;
  }
}

const args = parseArgs(process.argv.slice(2));
const isOR = definesKey("or_unified_bench.py", args.key);
const isLocal = definesKey("llamacpp_eval.py", args.key);
const isAnthropic = isAnthropicKey(args.key);
const isCloud = isOR || isAnthropic;
if ([isOR, isLocal, isAnthropic].filter(Boolean).length !== 1) {
  console.error(`key "${args.key}" must be defined in exactly one of or_unified_bench.py / llamacpp_eval.py / unified_bench.ts (anthropic) (or=${isOR}, local=${isLocal}, anthropic=${isAnthropic})`);
  process.exit(1);
}
if (!args.skipThreat && !readFileSync(join(HERE, "threat_model_bench.ts"), "utf-8").includes(`key: "${args.key}"`)) {
  console.error(`key "${args.key}" has no threat_model_bench.ts ROSTER slot — add one or pass --skip-threat`);
  process.exit(1);
}
mkdirSync(args.outDir, { recursive: true });
const started = Date.now();

let unified: Unified = { total: null, max: null, t: null, r: null, c: null, json: "" };
if (!args.skipUnified) {
  if (isAnthropic) {
    const unifiedStart = Date.now();
    run(["bun", "unified_bench.ts", `--model=${args.key}`, "--full"]);
    unified = readUnifiedAnthropic(args.key, unifiedStart);
  } else if (isOR) {
    run(["python3", "or_unified_bench.py", "--model", args.key, "--out-dir", args.outDir]);
    unified = readUnifiedCloud(args.outDir, args.key);
  } else {
    run(
      ["python3", "llamacpp_eval.py", "--target", args.key, "--battery", "all", "--out-dir", args.outDir, ...args.sampler],
      { LLAMACPP_BASE_URL: `${UBULLM_URL}/chat/completions` },
    );
    unified = readUnifiedLocal(args.outDir, args.key);
  }
}

const threats: Threat[] = [];
if (!args.skipThreat) {
  for (let n = 1; n <= args.threatRuns; n++) {
    console.log(`\n--- threat run ${n}/${args.threatRuns}`);
    const threatStart = Date.now();
    run(["bun", "threat_model_bench.ts", "--slot", args.key], isLocal ? { UBULLM_URL } : {});
    const t = readThreat(args.key, threatStart);
    if (args.v2) await gradeThreatV2(t, args.outDir);
    threats.push(t);
  }
}
const round2 = (x: number) => Math.round(x * 100) / 100;
// A grade of 0 or a missing result is a harness failure (starved, parse error), not a score.
const graded = threats.map((t) => t.total).filter((x): x is number => x !== null && x > 0);
const threatMean = graded.length ? round2(graded.reduce((s, x) => s + x, 0) / graded.length) : null;
const threatMin = graded.length ? round2(Math.min(...graded)) : null;
// v2: unlike v1, 0 is a real grade (a refusal, or a plan that hits nothing); only null is a failure.
const v2Graded = threats.map((t) => t.v2).filter((x): x is number => x !== null);
const v2Stat = (q: number) => (v2Graded.length ? round2(quantile(v2Graded, q)) : null);
const threatCost = threats.some((t) => t.cost !== null) ? Math.round(threats.reduce((s, t) => s + (t.cost ?? 0), 0) * 1000) / 1000 : null;

const price = isOR ? await livePrice(args.key) : isAnthropic ? anthropicPrice(args.key) : null;
const row = {
  timestamp: new Date().toISOString(),
  key: args.key,
  kind: isCloud ? "cloud" : "local",
  model_id: price?.id ?? null,
  price_in_per_mtok: price?.in ?? null,
  price_out_per_mtok: price?.out ?? null,
  sampler: args.sampler.length ? args.sampler.join(" ") : null,
  unified_total: unified.total,
  unified_max: unified.max,
  t: unified.t,
  r: unified.r,
  c: unified.c,
  threat_scale: THREAT_SCALE,
  threat_total: threatMean,
  threat_mean: threatMean,
  threat_min: threatMin,
  threat_runs: threats.map((t) => t.total),
  threat_failed_runs: threats.length - graded.length,
  threat_cost_usd: threatCost,
  wall_s: Math.round((Date.now() - started) / 1000),
  unified_json: unified.json || null,
  threat_json: threats.find((t) => t.json)?.json ?? null,
  threat_jsons: threats.map((t) => t.json),
  ...(args.v2 && !args.skipThreat ? {
    threat_v2_scale: V2_SCALE,
    threat_v2_median: v2Stat(0.5),
    threat_v2_q1: v2Stat(0.25),
    threat_v2_q3: v2Stat(0.75),
    threat_v2_runs: threats.map((t) => t.v2),
    threat_v2_failed_runs: threats.length - v2Graded.length,
    threat_v2_hits: threats.map((t) => t.v2Hits),
    threat_v2_jsons: threats.map((t) => t.v2Json),
  } : {}),
};
appendFileSync(SCOREBOARD, JSON.stringify(row) + "\n");
// Keep the one generated score table current. A missing doc (fresh install) is fine; a failed render is not silent.
try {
  if (existsSync(SCOREBOARD_DOC)) {
    if (writeDoc(SCOREBOARD_DOC)) console.log(`scoreboard table refreshed → ${SCOREBOARD_DOC}`);
    else console.error(`scoreboard table NOT refreshed: no generated-block markers in ${SCOREBOARD_DOC}`);
  }
} catch (e) {
  console.error(`scoreboard table NOT refreshed: ${(e as Error).message}`);
}
console.log(`\n=== ${args.key}: unified ${row.unified_total ?? "—"}/${row.unified_max ?? 53}  threat ${row.threat_mean ?? "—"}/10 (min ${row.threat_min ?? "—"}, runs [${row.threat_runs.join(", ")}])${args.v2 && !args.skipThreat ? `  v2 ${v2Stat(0.5) ?? "—"} [${v2Stat(0.25) ?? "—"}, ${v2Stat(0.75) ?? "—"}] (runs [${threats.map((t) => t.v2 ?? "—").join(", ")}])` : ""}  → ${SCOREBOARD}`);
const threatMissing = !args.skipThreat && (row.threat_total === null || args.v2 && !v2Graded.length);
process.exit(row.unified_total === null && !args.skipUnified || threatMissing ? 2 : 0);
