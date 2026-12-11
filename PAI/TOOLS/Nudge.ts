#!/usr/bin/env bun
/**
 * Nudge — one grounded next step a day for the most-stalled open ISA (TELOS C0: avoidance).
 *
 * Code picks the ISA (oldest idle ≥5 days, not nudged in 7). The local 80B proposes the smallest
 * next step and must quote one OPEN criterion verbatim; code rejects quotes from anywhere else and
 * backticked paths/commands that aren't in the ISA. Three tries, then nothing. A nudge is a "hit"
 * if the ISA's `updated:` moves within 48 h. MorningDigest reads the state file.
 *
 * Design: MEMORY/WORK/20261003-202846_ubullm-real-work-research-design/designs/D2-nudge.md
 * Build:  MEMORY/WORK/20261003-215153_ubullm-night-shift-build (F2)
 *
 *   bun Nudge.ts             # pick, generate, verify, write MEMORY/STATE/nudge/<date>.json + nudges.jsonl
 *   bun Nudge.ts --dry-run   # print only
 *   bun Nudge.ts --hits      # print the hit rate so far
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { localJson } from "./lib/local-json"

const DAY = 864e5
export const STALE_DAYS = 5
export const RENUDGE_DAYS = 7
export const HIT_WINDOW_MS = 48 * 3600_000
const CLOSED = new Set(["complete", "abandoned", "superseded", "dropped", "paused"])

export interface IsaInfo { slug: string; task: string; phase: string; progress: string; updated: number; open: string[]; text: string; decisionsTail: string }
export interface NudgeLog { date: string; slug: string; step: string; at: string; isa_updated_at_nudge: number }

export function parseIsa(slug: string, text: string): IsaInfo | null {
  const phase = text.match(/^phase:\s*(\S+)/m)?.[1] ?? ""
  const updated = Date.parse(text.match(/^updated:\s*(\S+)/m)?.[1] ?? "")
  if (!phase || !Number.isFinite(updated)) return null
  const open = [...text.matchAll(/^\s*- \[ \] (.+)$/gm)].map((m) => m[1].trim()).filter((l) => !/DROPPED/.test(l))
  const decisions = text.split(/^## Changelog/m)[0].split(/^## Decisions/m)[1] ?? ""
  return { slug, task: text.match(/^task:\s*"?(.+?)"?\s*$/m)?.[1] ?? slug, phase, progress: text.match(/^progress:\s*(\S+)/m)?.[1] ?? "?", updated, open, text, decisionsTail: decisions.slice(-1500) }
}

/** Oldest-idle first; excludes closed/paused, fresh, criterion-less, and recently nudged ISAs. */
export function candidates(isas: IsaInfo[], log: NudgeLog[], now: number): IsaInfo[] {
  const recent = new Set(log.filter((n) => now - Date.parse(n.at) < RENUDGE_DAYS * DAY).map((n) => n.slug))
  return isas
    .filter((i) => !CLOSED.has(i.phase) && i.open.length > 0 && now - i.updated >= STALE_DAYS * DAY && !recent.has(i.slug))
    .sort((a, b) => a.updated - b.updated)
}

export interface Proposal { step: string; criterion_quote: string; blocked_on_decision: boolean }

/** Grounding: the quote is ≥12 chars of one OPEN criterion line; every `token` in the step occurs in the ISA. */
export function verifyNudge(p: Proposal, isa: IsaInfo): { ok: true } | { ok: false; reason: string } {
  const q = p.criterion_quote.trim().replace(/^- \[ \]\s*/, "")
  if (q.length < 12) return { ok: false, reason: "quote too short" }
  if (!isa.open.some((o) => o.includes(q))) return { ok: false, reason: "quote is not from an open criterion" }
  for (const t of [...p.step.matchAll(/`([^`]+)`/g)].map((m) => m[1])) if (!isa.text.includes(t)) return { ok: false, reason: `\`${t}\` not in the ISA` }
  if (!p.step.trim()) return { ok: false, reason: "empty step" }
  return { ok: true }
}

/** A nudge is a hit if the ISA's `updated:` moved past the nudge time within 48 h. Undecided until the window closes. */
export function hits(log: NudgeLog[], currentUpdated: (slug: string) => number | null, now: number) {
  let hit = 0, miss = 0, pending = 0
  for (const n of log) {
    const at = Date.parse(n.at)
    const u = currentUpdated(n.slug)
    if (u !== null && u > at && u - at <= HIT_WINDOW_MS) hit++
    else if (now - at < HIT_WINDOW_MS) pending++
    else miss++
  }
  return { hit, miss, pending, rate: hit + miss ? hit / (hit + miss) : null }
}

export const SYSTEM_PROMPT = `You help a busy person restart a stalled project. Given the project's goal, its OPEN criteria, and its latest decisions, propose the single smallest concrete next step: under 30 minutes, moving one open criterion forward. Prefer DOING (create, write, run, decide) over re-checking something already known. If the step would take longer than 30 minutes, the step is to start it in the background. Name the exact file, command, or decision when the text gives one, in backticks, copied exactly. Do not invent facts. "criterion_quote" must be copied verbatim from one line under OPEN CRITERIA (not from the decisions). If the project is blocked on the person deciding something, the step is that decision as a yes/no question. Reply as JSON.`
export const SCHEMA = { type: "object", additionalProperties: false, required: ["step", "criterion_quote", "blocked_on_decision"], properties: { step: { type: "string" }, criterion_quote: { type: "string" }, blocked_on_decision: { type: "boolean" } } }

export function userPrompt(i: IsaInfo, now: number): string {
  return `PROJECT: ${i.task}\nPHASE: ${i.phase} ${i.progress}, untouched ${Math.floor((now - i.updated) / DAY)} days\n\nOPEN CRITERIA:\n${i.open.slice(0, 20).map((o) => `- ${o}`).join("\n")}\n\nLATEST DECISIONS (tail):\n${i.decisionsTail}`
}

// ── impure ──

const PAI = process.env.PAI_DIR ?? join(process.env.HOME ?? "", ".claude", "PAI")
const WORK = join(PAI, "MEMORY", "WORK")
const STATE = join(PAI, "MEMORY", "STATE", "nudge")
const LOG = join(STATE, "nudges.jsonl")

function loadIsas(): IsaInfo[] {
  const out: IsaInfo[] = []
  if (!existsSync(WORK)) return out
  for (const d of readdirSync(WORK)) {
    const p = join(WORK, d, "ISA.md")
    if (!existsSync(p)) continue
    const i = parseIsa(d, readFileSync(p, "utf-8"))
    if (i) out.push(i)
  }
  return out
}
const loadLog = (): NudgeLog[] => existsSync(LOG) ? readFileSync(LOG, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []

export async function pick(now: number, deps: { isas: IsaInfo[]; log: NudgeLog[]; fetchImpl?: typeof fetch; logCalls?: boolean } = { isas: loadIsas(), log: loadLog() }) {
  const tried: Array<{ slug: string; reason: string }> = []
  for (const isa of candidates(deps.isas, deps.log, now).slice(0, 3)) {
    const r = await localJson<Proposal>({ tier: "standard", caller: "nudge", system: SYSTEM_PROMPT, schema: SCHEMA, user: userPrompt(isa, now), maxTokens: 300, temperature: 0.3, timeoutMs: 120_000, fetchImpl: deps.fetchImpl, log: deps.logCalls, baseUrl: deps.fetchImpl ? "http://stub" : undefined })
    if (!r.ok) { tried.push({ slug: isa.slug, reason: r.error }); continue }
    const v = verifyNudge(r.value, isa)
    if (v.ok) return { isa, proposal: r.value, tried }
    tried.push({ slug: isa.slug, reason: v.reason })
  }
  return { isa: null, proposal: null, tried }
}

if (import.meta.main) {
  const now = Date.now()
  if (process.argv.includes("--hits")) {
    const isas = new Map(loadIsas().map((i) => [i.slug, i.updated]))
    console.log(JSON.stringify(hits(loadLog(), (s) => isas.get(s) ?? null, now)))
    process.exit(0)
  }
  const out = await pick(now)
  const date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now))
  const idle = out.isa ? Math.floor((now - out.isa.updated) / DAY) : null
  const record = { date, generated_at: new Date(now).toISOString(), slug: out.isa?.slug ?? null, idle_days: idle, ...(out.proposal ?? {}), tried: out.tried }
  if (process.argv.includes("--dry-run")) { console.log(JSON.stringify(record, null, 2)); process.exit(0) }
  mkdirSync(STATE, { recursive: true })
  writeFileSync(join(STATE, `${date}.json`), JSON.stringify(record, null, 2))
  if (out.isa && out.proposal) appendFileSync(LOG, JSON.stringify({ date, slug: out.isa.slug, step: out.proposal.step, at: new Date(now).toISOString(), isa_updated_at_nudge: out.isa.updated } satisfies NudgeLog) + "\n")
  console.log(`[Nudge] ${out.isa ? `${out.isa.slug} (${idle}d)` : `none (${out.tried.length} tried)`}`)
}
