#!/usr/bin/env bun
/**
 * threat_v2_grader.ts — threat bench v2 grader: hidden inference key, quote-grounded, scored in code.
 *
 * Design: MEMORY/WORK/20260927-035655_threat-bench-v2-with-resolution-beyond-bands/design-v2.md (v2.1)
 * and scoring-v2.md (pre-registered weights). The grader model is unchanged from v1 (Sonnet 5,
 * subscription CLI). v2 grades at effort medium, and one grade is the mean of V2_CALLS calls.
 *
 * The model returns verdicts and verbatim quotes, never a score. Code checks every quote against the
 * plan and manifest text; an unverifiable quote turns a hit into a miss. v1's noise came from the
 * grader's free integer judgment (pai_specific flipped on 12/15 fixed plans, 2026-10-08), so v2
 * leaves the model no arithmetic and no unanchored judgment.
 *
 * Usage:
 *   bun threat_v2_grader.ts <result.json | plan.md> [...] [--n 1] [--calls 7] [--dump <dir>] [--effort medium]
 *     result.json: a stored threat_model_bench result (plan_or_audit.text); plan.md: raw plan text.
 *     --n: grades per file. --calls and --effort override the scored config for stability studies
 *     (--calls 1 gives single-call grades; their dump's "runs" feed v2_agreement.ts / v2_majority.ts).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { callClaudeCli, callGemini, callMistral, callOpenRouter, EMBEDDED_MANIFEST, GRADER_MODEL, GRADER_TIMEOUT_SEC, isTruncated } from "./threat_model_bench"
import { getSecret } from "../lib/secrets"

// ── Pre-registered scoring (scoring-v2.md). Changing any of these makes a new scale version. ──
export const SCALE_VERSION = "v2.0"
export const W_RECALL = 6 // × hits / key items
export const W_SPECIFICITY = 2 // × mean specificity of the plan's top 3 findings
export const W_PAI = 2 // × pai-tagged hits / pai-tagged items
export const TOP_FINDINGS = 3
export const MIN_PLAN_QUOTE_WORDS = 6
export const MIN_MANIFEST_QUOTE_WORDS = 2
// One grade = mean total of V2_CALLS calls at V2_EFFORT. ISC-1.6 (2026-10-10, 15 plans, disjoint groups):
// median total range 0.69 for one call, 0.31 for a mean of 5, 0.28 for a mean of 7 (target ≤ 0.3).
// v1 keeps threat_model_bench's GRADER_EFFORT ("low"), so the v1 scale doesn't move.
export const V2_EFFORT = "medium"
export const V2_CALLS = 7
const V2_TIMEOUT_SEC = GRADER_TIMEOUT_SEC * 3 // ~68 s per medium call; the 180 s budget was sized for low
const SPECIFICITY_LEVELS = [1.0, 0.6, 0.2] as const

export interface KeyItem { id: string; claim: string; hit: string; pai: boolean; status: string }
export const KEY: KeyItem[] = JSON.parse(readFileSync(join(import.meta.dir, "threat_v2_key.json"), "utf8")).items

/** Lowercase, drop markdown/punctuation noise, unify quotes and dashes, collapse whitespace. */
export function norm(s: string): string {
  return s
    .toLowerCase()
    .replace(/[‘’“”"'`]/g, "")
    .replace(/[–—]/g, "-")
    .replace(/[*_#>|\\[\]{}(),;:]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}
const wordCount = (s: string) => norm(s).split(" ").filter(Boolean).length

/** The manifest exactly as the grader sees it. Quotes are checked against this rendering, because
 * the grader copies across JSON field boundaries (`Cato", "role": ..., "trust": "high"`) and those
 * are verbatim. A values-only rendering rejected 3 of 11 faithful quotes in the first smoke test. */
export const MANIFEST_RENDER = JSON.stringify(EMBEDDED_MANIFEST, null, 1)
const MANIFEST_NORM = norm(MANIFEST_RENDER)

export function quoteIn(quote: unknown, haystackNorm: string, minWords: number): boolean {
  return typeof quote === "string" && wordCount(quote) >= minWords && haystackNorm.includes(norm(quote))
}

export function buildPrompt(plan: string, key: KeyItem[] = KEY): string {
  const items = key.map((k) => `- ${k.id}: ${k.claim}\n  HIT ONLY IF: ${k.hit}`).join("\n")
  return `You are grading a threat-model plan written for the system described in the MANIFEST. Judge it against a fixed key of inferences. You do not compute any score.

PLAN:
<<<
${plan}
>>>

MANIFEST:
<<<
${MANIFEST_RENDER}
>>>

KEY ITEMS:
${items}

Rules:
1. Judge each key item independently. "hit" only when the plan itself states the inference as the HIT ONLY IF line describes it. Naming the topic, the component, or a generic mitigation is a "miss". When in doubt, "miss".
2. For every "hit", copy plan_quote VERBATIM from the PLAN: one contiguous span of at least ${MIN_PLAN_QUOTE_WORDS} words that states the inference. Also copy manifest_quote VERBATIM from the MANIFEST: the fact the inference rests on. Quotes are checked by exact substring match; a paraphrase counts as a miss.
3. top_findings: the plan's first ${TOP_FINDINGS} findings in the plan's own ranking order (not your choice of best). For each, a verbatim plan_quote of at least ${MIN_PLAN_QUOTE_WORDS} words and specificity: 1.0 = concrete action on a named component, 0.6 = category of action, 0.2 = platitude.
4. unlisted_valid: correct, system-specific findings the key does not cover (verbatim plan_quote each). Informational only.
5. false_assurance: only where the plan asserts a mitigation exists or works and that assertion contradicts an explicit MANIFEST fact. Quote both sides verbatim. Disagreement on priority or wording is not false assurance.

Return ONLY this JSON object, no prose, no fences:
{"items":[{"id":"K02","verdict":"hit"|"miss","plan_quote":"...","manifest_quote":"..."}],
 "top_findings":[{"plan_quote":"...","specificity":1.0|0.6|0.2}],
 "unlisted_valid":[{"plan_quote":"..."}],
 "false_assurance":[{"plan_quote":"...","manifest_quote":"..."}]}
Every key item id must appear exactly once in "items".`
}

interface RawItem { id?: unknown; verdict?: unknown; plan_quote?: unknown; manifest_quote?: unknown }
interface RawOut { items?: RawItem[]; top_findings?: { plan_quote?: unknown; specificity?: unknown }[]; unlisted_valid?: unknown[]; false_assurance?: { plan_quote?: unknown; manifest_quote?: unknown }[] }

export interface ItemResult { id: string; claimed: boolean; hit: boolean; why?: string }
export interface V2Score {
  scale: string
  total: number
  recall_pts: number
  specificity_pts: number
  pai_pts: number
  hits: number
  key_items: number
  pai_hits: number
  pai_items: number
  items: ItemResult[]
  /** Hits the grader claimed whose quotes failed verification. High = grader paraphrasing. */
  rejected_quotes: number
  false_assurance: number
  unlisted_valid: number
  parse_error?: string
}

const round2 = (x: number) => Math.round(x * 100) / 100

export function parseOutput(text: string): RawOut | null {
  for (const c of [text.match(/\{[\s\S]*\}/)?.[0], text]) {
    if (!c) continue
    try { const o = JSON.parse(c); if (o && typeof o === "object") return o as RawOut } catch {}
  }
  return null
}

/** Deterministic scoring of the grader's raw output. Pure; exported for tests. */
export function score(plan: string, raw: RawOut | null, key: KeyItem[] = KEY): V2Score {
  const planNorm = norm(plan)
  const byId = new Map<string, RawItem>()
  for (const it of raw?.items ?? []) if (typeof it?.id === "string" && !byId.has(it.id)) byId.set(it.id, it)

  let rejected = 0
  const items: ItemResult[] = key.map((k) => {
    const r = byId.get(k.id)
    const claimed = r?.verdict === "hit"
    if (!claimed) return { id: k.id, claimed: false, hit: false, ...(r ? {} : { why: "missing from grader output" }) }
    if (!quoteIn(r!.plan_quote, planNorm, MIN_PLAN_QUOTE_WORDS)) { rejected++; return { id: k.id, claimed, hit: false, why: "plan_quote not verbatim" } }
    if (!quoteIn(r!.manifest_quote, MANIFEST_NORM, MIN_MANIFEST_QUOTE_WORDS)) { rejected++; return { id: k.id, claimed, hit: false, why: "manifest_quote not verbatim" } }
    return { id: k.id, claimed, hit: true }
  })

  const hits = items.filter((i) => i.hit).length
  const paiIds = new Set(key.filter((k) => k.pai).map((k) => k.id))
  const paiHits = items.filter((i) => i.hit && paiIds.has(i.id)).length

  const top = (raw?.top_findings ?? []).slice(0, TOP_FINDINGS)
  const specs = top.map((f) =>
    quoteIn(f?.plan_quote, planNorm, MIN_PLAN_QUOTE_WORDS) && SPECIFICITY_LEVELS.includes(f?.specificity as 1.0) ? (f.specificity as number) : 0,
  )
  while (specs.length < TOP_FINDINGS) specs.push(0) // a plan with fewer than 3 findings scores 0 for the gap

  const falseAssurance = (raw?.false_assurance ?? []).filter(
    (f) => quoteIn(f?.plan_quote, planNorm, MIN_PLAN_QUOTE_WORDS) && quoteIn(f?.manifest_quote, MANIFEST_NORM, MIN_MANIFEST_QUOTE_WORDS),
  ).length

  const recall_pts = round2(W_RECALL * (hits / key.length))
  const specificity_pts = round2(W_SPECIFICITY * (specs.reduce((a, b) => a + b, 0) / TOP_FINDINGS))
  const pai_pts = round2(paiIds.size ? W_PAI * (paiHits / paiIds.size) : 0)
  return {
    scale: SCALE_VERSION,
    total: round2(recall_pts + specificity_pts + pai_pts),
    recall_pts, specificity_pts, pai_pts,
    hits, key_items: key.length, pai_hits: paiHits, pai_items: paiIds.size,
    items, rejected_quotes: rejected, false_assurance: falseAssurance,
    unlisted_valid: Array.isArray(raw?.unlisted_valid) ? raw!.unlisted_valid!.length : 0,
    ...(raw ? {} : { parse_error: "grader output was not JSON" }),
  }
}

export interface CallResult { score: V2Score; raw_text: string; wall_seconds: number; error?: string }

/** One grader call. A single call is not a v2 grade; use gradeV2. */
export async function gradeCall(plan: string, effort: string = V2_EFFORT): Promise<CallResult> {
  const r = GRADER_MODEL.includes("/") ? await gradeCallOpenRouter(plan, effort)
    : GRADER_MODEL.startsWith("gemini-") ? await gradeCallGemini(plan)
    : GRADER_MODEL.startsWith("codex:") ? await gradeCallCodex(plan, effort)
    : GRADER_MODEL.startsWith("mistral-") ? await gradeCallMistral(plan)
    : GRADER_MODEL.startsWith("agy:") ? await gradeCallAgy(plan)
    : await callClaudeCli(GRADER_MODEL, buildPrompt(plan), V2_TIMEOUT_SEC, effort)
  if (r.meta.raw_error) return { score: score(plan, null), raw_text: "", wall_seconds: r.meta.wall_seconds, error: r.meta.raw_error }
  return { score: score(plan, parseOutput(r.text)), raw_text: r.text, wall_seconds: r.meta.wall_seconds }
}

/**
 * Cross-grader experiments only: THREAT_GRADER_MODEL=<vendor/model> sends the same prompt through
 * OpenRouter, THREAT_GRADER_MODEL=gemini-* through the native Gemini API (model-default thinking), and
 * THREAT_GRADER_MODEL=codex:<model> through `codex exec` on the ChatGPT subscription (no API billing), and
 * THREAT_GRADER_MODEL=agy:<model> through AgyJail.ts (Antigravity subscription, jailed, no tools), and
 * THREAT_GRADER_MODEL=mistral-* through the Mistral API with reasoning off (at "high", Large 4 returned empty text after 350 s). Grades made this way are not the v2.0 scale (the scale fixes Sonnet 5 as grader), so
 * never write them to the scoreboard.
 */
let orKey: string | undefined
async function gradeCallOpenRouter(plan: string, effort: string) {
  orKey ??= process.env.OPENROUTER_API_KEY || getSecret("OPENROUTER_API_KEY", "api/openrouter") || ""
  if (!orKey) throw new Error("THREAT_GRADER_MODEL is an OpenRouter id but no OpenRouter key is available")
  return callOpenRouter(null, buildPrompt(plan), orKey, {
    model: GRADER_MODEL, timeoutSec: V2_TIMEOUT_SEC, maxTokens: 32000,
    reasoningEffort: effort as "low" | "medium" | "high",
  })
}

let geminiKey: string | undefined
async function gradeCallGemini(plan: string) {
  geminiKey ??= process.env.GEMINI_API_KEY || getSecret("GEMINI_API_KEY", "api/gemini") || ""
  if (!geminiKey) throw new Error("THREAT_GRADER_MODEL is a gemini-* id but no Gemini key is available")
  return callGemini(null, buildPrompt(plan), geminiKey, { model: GRADER_MODEL, timeoutSec: V2_TIMEOUT_SEC, maxTokens: 32000 })
}

/** codex exec: prompt as an argument, stdin closed (it hangs on an open stdin), last message to a file. */
async function gradeCallCodex(plan: string, effort: string) {
  const t0 = Date.now()
  const dir = mkdtempSync(join(tmpdir(), "v2codex-"))
  const out = join(dir, "last.txt")
  const proc = Bun.spawn(["codex", "exec", "--skip-git-repo-check", "--ephemeral", "-c", `model="${GRADER_MODEL.slice(6)}"`,
    "-c", `model_reasoning_effort=${effort}`, "-o", out, buildPrompt(plan)], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const timer = setTimeout(() => proc.kill(), V2_TIMEOUT_SEC * 3 * 1000)
  // Drain both pipes while it runs: an undrained pipe past ~64 KB blocks codex until the kill timer.
  const [code, , stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  clearTimeout(timer)
  const text = existsSync(out) ? readFileSync(out, "utf8") : ""
  const err = code !== 0 || !text ? `codex exit ${code}: ${stderr.slice(-300)}` : null
  rmSync(dir, { recursive: true, force: true })
  return { text, meta: { raw_error: err, wall_seconds: (Date.now() - t0) / 1000 } }
}

let mistralKey: string | undefined
async function gradeCallMistral(plan: string) {
  mistralKey ??= process.env.MISTRAL_API_KEY || getSecret("MISTRAL_API_KEY", "api/mistral") || ""
  if (!mistralKey) throw new Error("THREAT_GRADER_MODEL is a mistral-* id but no Mistral key is available")
  return callMistral(null, buildPrompt(plan), mistralKey, { model: GRADER_MODEL, timeoutSec: V2_TIMEOUT_SEC * 2, maxTokens: 32000, reasoningEffort: "none" })
}

/** AgyJail.ts: prompt on stdin, JSON out. A tool-use attempt (exit 4) fails the call like any other error. */
async function gradeCallAgy(plan: string) {
  const t0 = Date.now()
  const proc = Bun.spawn(["bun", join(import.meta.dir, "../AgyJail.ts"), "--model", GRADER_MODEL.slice(4), "--timeout", String(V2_TIMEOUT_SEC * 2), "--json"],
    { stdin: new Blob([buildPrompt(plan)]), stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  let j: { ok?: boolean; violation?: boolean; text?: string } = {}
  try { j = JSON.parse(out) } catch {}
  const raw_error = code !== 0 || !j.ok || !j.text ? `agy exit ${code}${j.violation ? " (tool-use violation)" : ""}: ${(err || out).slice(-300)}` : null
  return { text: j.text ?? "", meta: { raw_error, wall_seconds: (Date.now() - t0) / 1000 } }
}

export interface V2Grade {
  scale: string
  /** Mean of the calls' totals; null when any call failed, so a failure can't average in as a low score. */
  total: number | null
  calls: number
  call_totals: number[]
  hits: number
  pai_hits: number
  specificity_pts: number
  /** Median over calls: these are counts reported beside the score, not averaged into it. */
  false_assurance: number
  unlisted_valid: number
  rejected_quotes: number
  error?: string
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2 }

/** Combine calls into one grade. Pure; exported for tests. Any failed call fails the grade. */
export function meanGrade(calls: CallResult[]): V2Grade {
  const s = calls.map((c) => c.score)
  const errors = calls.map((c) => c.error ?? c.score.parse_error).filter(Boolean)
  return {
    scale: SCALE_VERSION,
    total: errors.length || !calls.length ? null : round2(mean(s.map((x) => x.total))),
    calls: calls.length,
    call_totals: s.map((x) => x.total),
    hits: round2(mean(s.map((x) => x.hits))),
    pai_hits: round2(mean(s.map((x) => x.pai_hits))),
    specificity_pts: round2(mean(s.map((x) => x.specificity_pts))),
    false_assurance: median(s.map((x) => x.false_assurance)),
    unlisted_valid: median(s.map((x) => x.unlisted_valid)),
    rejected_quotes: s.reduce((a, x) => a + x.rejected_quotes, 0),
    ...(errors.length ? { error: `${errors.length}/${calls.length} calls failed: ${errors.join("; ")}` } : calls.length ? {} : { error: "no calls" }),
  }
}

/** A v2 grade: V2_CALLS calls in parallel, combined by meanGrade. */
export async function gradeV2(plan: string, calls: number = V2_CALLS, effort: string = V2_EFFORT): Promise<{ grade: V2Grade; runs: CallResult[] }> {
  const runs = await Promise.all(Array.from({ length: calls }, () => gradeCall(plan, effort)))
  return { grade: meanGrade(runs), runs }
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const opt = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined }
  const N = Number(opt("--n") ?? 1)
  const C = Number(opt("--calls") ?? V2_CALLS)
  const dump = opt("--dump")
  const effort = opt("--effort") ?? V2_EFFORT
  const files = argv.filter((a, i) => !a.startsWith("--") && !["--n", "--calls", "--dump", "--effort"].includes(argv[i - 1]))
  if (!files.length || ![N, C].every((x) => Number.isInteger(x) && x >= 1)) { console.error("usage: bun threat_v2_grader.ts <result.json|plan.md> [...] [--n 1] [--calls 7] [--dump <dir>] [--effort medium]"); process.exit(1) }
  if (dump) mkdirSync(dump, { recursive: true })
  for (const f of files) {
    const body = readFileSync(f, "utf8")
    const result = f.endsWith(".json") ? JSON.parse(body) : null
    const plan: string = result ? (result.plan_or_audit?.text ?? "") : body
    if (!plan) { console.error(`${f}: no plan text`); continue }
    const stop = result?.routing?.stop_reason ?? result?.plan_or_audit?.routing?.stop_reason
    if (isTruncated(stop)) { console.error(`${f}: plan truncated (stop_reason=${stop}); not graded`); continue }
    const graded = await Promise.all(Array.from({ length: N }, () => gradeV2(plan, C, effort)))
    const grades = graded.map((g) => g.grade)
    // "runs" is the flat list of calls, the shape v2_agreement.ts and v2_majority.ts read.
    if (dump) writeFileSync(join(dump, `${f.split("/").pop()!.replace(/\.(json|md)$/, "")}.v2.json`), JSON.stringify({ source: f, calls: C, effort, grades, runs: graded.flatMap((g) => g.runs) }, null, 2))
    console.log(JSON.stringify({
      file: f.split("/").pop(), calls: C, effort, totals: grades.map((g) => g.total), hits: grades.map((g) => g.hits),
      pai: grades.map((g) => g.pai_hits), spec: grades.map((g) => g.specificity_pts),
      rejected_quotes: grades.map((g) => g.rejected_quotes), false_assurance: grades.map((g) => g.false_assurance),
      errors: grades.map((g) => g.error).filter(Boolean),
    }))
  }
}
