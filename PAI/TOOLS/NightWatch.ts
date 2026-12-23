#!/usr/bin/env bun
/**
 * NightWatch — a verified "what happened overnight" brief for the 07:02 digest.
 *
 * Code collects numbered facts (Pulse jobs, missing runs, alerts, tool failures, model calls,
 * git, ISAs, systemd) and assigns each a severity. The local 80B only selects and phrases:
 * every bullet must cite fact ids, and code rejects bullets whose numbers, `identifiers`,
 * or causal claims don't appear in the cited facts. If the model is down or too many bullets
 * fail, the section is the raw action facts. It never calls a notifier; MorningDigest reads
 * the state file.
 *
 * Design: MEMORY/WORK/20261003-202846_ubullm-real-work-research-design/designs/D1-night-watch.md
 * Build:  MEMORY/WORK/20261003-215153_ubullm-night-shift-build (F1)
 *
 *   bun NightWatch.ts            # collect, generate, verify, write MEMORY/STATE/night-watch/<date>.json
 *   bun NightWatch.ts --dry-run  # print, write nothing
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, openSync, readSync, fstatSync, closeSync } from "fs"
import { join } from "path"
import { spawnSync } from "child_process"
import { localJson } from "./lib/local-json"

export type Severity = "action" | "fyi"
/** `shown`: code-written FYI text the reader sees verbatim (drill items). Never sent to the model, so a rewrite can't drop the "(drill)" label. */
export interface Fact { id: string; source: string; severity: Severity; text: string; shown?: boolean }
export interface Bullet { text: string; facts: string[]; bucket: Severity }
export interface Problem { bullet: number; kind: "unknown-fact-id" | "number-not-in-cited-facts" | "identifier-not-in-cited-facts" | "speculation" | "action-without-action-fact"; value?: string }

const DAY = 24 * 3600_000

// ── severity rules (pure) ──

/** Output that reads like an LLM job declining or faking its work. The memory-consolidation signature (2026-07-12 → 10-03). */
export const REFUSAL_RE = /\b(?:I can(?:'|no)t (?:run|execute|access)|I(?:'m| am) (?:not able|unable) to|I don'?t have (?:access|a (?:bash|shell))|no (?:bash|shell)(?:\/\w+)? (?:execution )?(?:tool|access)|only have access to)\b|<invoke name=/i
/** Repeated output is only news when it reads like a warning; identical success lines ("No alerts.") are routine. */
export const WARNY_RE = /\b(?:skipped|not set|missing|error|fail(?:ed|ure)?|warn(?:ing)?|denied|refused|NEW)\b|🚨|⚠/i
export const DRILL_RE = /\b(?:probe-\w*|drill-\w*|\w+-drill)\b/i

export interface JobWindow { name: string; runs: number; failed: number; quiet: number; outputs: string[] }

/** Pulse log rows (already limited to the window) → per-job tallies. */
export function tallyJobs(rows: Array<{ level?: string; msg?: string; outputPreview?: string }>): Map<string, JobWindow> {
  const jobs = new Map<string, JobWindow>()
  for (const r of rows) {
    const m = String(r.msg ?? "").match(/^(\S+) (completed|failed|errored|timed out)/)
    if (!m) continue
    const j = jobs.get(m[1]) ?? { name: m[1], runs: 0, failed: 0, quiet: 0, outputs: [] }
    j.runs++
    if (m[2] !== "completed") j.failed++
    else if (String(r.msg).includes("nothing to report")) j.quiet++
    else j.outputs.push(String(r.outputPreview ?? r.msg).replace(/\s+/g, " ").slice(0, 160))
    jobs.set(m[1], j)
  }
  return jobs
}

export function jobFacts(jobs: Map<string, JobWindow>): Array<Omit<Fact, "id">> {
  const out: Array<Omit<Fact, "id">> = []
  for (const j of [...jobs.values()].sort((a, b) => b.runs - a.runs)) {
    const last = j.outputs.at(-1)
    const counts = new Map<string, number>()
    for (const o of j.outputs) counts.set(o, (counts.get(o) ?? 0) + 1)
    const warn = [...counts].filter(([o, n]) => n >= 3 && WARNY_RE.test(o)).sort((a, b) => b[1] - a[1])[0]
    const refusalOut = j.outputs.findLast((o) => REFUSAL_RE.test(o))
    const drill = DRILL_RE.test(j.name)
    const action = !drill && (j.failed > 0 || !!refusalOut || !!warn)
    let text = `job ${j.name}: ${j.runs} runs, ${j.failed} failed, ${j.quiet} nothing-to-report`
    // Quote the output that made it news, not whatever happened to come last.
    if (refusalOut) text += `; output reads like the job declined or faked its work: ${refusalOut}`
    else if (warn) text += `; the same warning repeated ${warn[1]} times: ${warn[0]}`
    else if (last) text += `; latest output: ${last}`
    if (drill) text += " (drill)"
    out.push({ source: "pulse", severity: action ? "action" : "fyi", text, ...(drill ? { shown: true } : {}) })
  }
  return out
}

/**
 * Enabled jobs whose cron schedule fires at least daily but that logged no run in the window.
 * `everRan` is the job names in Pulse's state file: a job missing there is new and gets a "first run
 * pending" FYI instead of a warning. `self` (Night Watch, which is mid-run while it checks) is skipped.
 */
export function missingRuns(toml: string, seen: Set<string>, everRan: Set<string>, self: string): Array<Omit<Fact, "id">> {
  const out: Array<Omit<Fact, "id">> = []
  for (const block of toml.split(/^\[\[job\]\]\s*$/m).slice(1)) {
    const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1]
    const sched = block.match(/^schedule\s*=\s*"([^"]+)"/m)?.[1]
    if (!name || !sched || /^enabled\s*=\s*false\b/m.test(block)) continue
    const f = sched.trim().split(/\s+/)
    if (f.length !== 5 || f[2] !== "*" || f[3] !== "*" || f[4] !== "*") continue // weekly/monthly: not expected every day
    if (name === self || seen.has(name)) continue
    if (!everRan.has(name)) out.push({ source: "pulse", severity: "fyi", text: `job ${name} (schedule "${sched}") is new: first run pending` })
    else out.push({ source: "pulse", severity: "action", text: `job ${name} (schedule "${sched}") logged no run in the last 24h` })
  }
  return out
}

export interface AlertRow { ts: string; title: string; message: string; severity: string; source?: string; governor?: string; id?: string }
/**
 * A Cleartext Courier release ping: good news, not a problem. Each release logs twice (held overnight, then
 * released), so these collapse into one shown line keyed by commit. Matched on the message shape, not the
 * source alone, so a failing release job still surfaces as an action item.
 */
export const COURIER_RELEASE_RE = /^Cleartext Courier released "(.+?)" \(([0-9a-f]{7,40}),/
export function courierReleases(alerts: AlertRow[]): Map<string, string> {
  const bySha = new Map<string, string>()
  for (const a of alerts) {
    const m = a.source === "courier-release" ? a.message.match(COURIER_RELEASE_RE) : null
    if (m) bySha.set(m[2], m[1])
  }
  return bySha
}

export function alertFacts(alerts: AlertRow[]): Array<Omit<Fact, "id">> {
  const out: Array<Omit<Fact, "id">> = []
  const by: Record<string, number> = {}
  for (const a of alerts) by[a.severity] = (by[a.severity] ?? 0) + 1
  out.push({ source: "alerts", severity: "fyi", text: `${alerts.length} alerts: ${Object.entries(by).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}` })
  const releases = courierReleases(alerts)
  if (releases.size) out.push({ source: "alerts", severity: "fyi", shown: true, text: `📰 Cleartext Courier released ${[...releases].map(([sha, t]) => `"${t}" (${sha})`).join("; ")}` })
  const isRelease = (a: AlertRow) => a.source === "courier-release" && COURIER_RELEASE_RE.test(a.message)
  for (const a of alerts.filter((a) => (a.severity === "P0" || a.severity === "P1") && !isRelease(a)).slice(0, 10)) {
    // Drill status comes only from the alert id, which the sender builds from a session id or a job
    // name (`canary-<session>`, `breaker-<job>`). Title and message carry free text such as tripped
    // input, so a real P0 that merely mentions "probe-" must not be downgraded.
    const drill = DRILL_RE.test(a.id ?? "")
    out.push({ source: "alerts", severity: drill ? "fyi" : "action", text: `${a.severity} alert "${a.title}": ${a.message.replace(/\s+/g, " ").slice(0, 160)} (${a.source ?? "?"})${drill ? " (drill)" : ""}`, ...(drill ? { shown: true } : {}) })
  }
  return out
}

export function numberFacts(facts: Array<Omit<Fact, "id">>): Fact[] {
  return facts.map((f, i) => ({ ...f, id: `F${i + 1}` }))
}

// ── verification (pure) ──

const SPECULATION_RE = /\b(likely|probably|potential(?:ly)?|possibly|suggests?|aligns? with|due to|because|traced to|triggered by|indicat(?:es|ing)|caused by)\b/gi

const STOP = new Set(["the", "and", "for", "was", "were", "has", "had", "have", "its", "his", "her", "this", "that", "with", "from", "into", "every", "each", "run", "runs", "job"])
export function causeGrounded(rest: string, hay: string): boolean {
  const clause = rest.trim().split(/[.;:,]|\s—\s/)[0]
  const words = (clause.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []).filter((w) => !STOP.has(w))
  if (!words.length) return false
  const h = hay.toLowerCase()
  return words.filter((w) => h.includes(w)).length / words.length >= 0.5
}

export function verifyBullets(bullets: Bullet[], facts: Fact[]): Problem[] {
  const byId = new Map(facts.map((f) => [f.id, f]))
  const problems: Problem[] = []
  bullets.forEach((b, i) => {
    const cited = b.facts.map((id) => byId.get(id))
    if (!b.facts.length || cited.some((c) => !c)) problems.push({ bullet: i, kind: "unknown-fact-id", value: b.facts.join(",") })
    const hay = cited.filter(Boolean).map((c) => c!.text).join(" \n ")
    // The model's own fact references and severity labels are not claims.
    const body = b.text.replace(/\(?\bF\d+(?:\s*,\s*F\d+)*\)?/g, "").replace(/\bP[0-3]\b/g, "")
    for (const m of body.matchAll(SPECULATION_RE)) {
      // "skipped because X is not set" is a restatement, not a guess, when the cited facts carry
      // at least half of the clause's content words. "likely broken by a network issue" carries none.
      if (!causeGrounded(body.slice((m.index ?? 0) + m[0].length), hay)) problems.push({ bullet: i, kind: "speculation", value: m[0] })
    }
    for (const t of [...body.matchAll(/`([^`]+)`/g)].map((m) => m[1])) if (!hay.includes(t)) problems.push({ bullet: i, kind: "identifier-not-in-cited-facts", value: t })
    const bodyNoIds = body.replace(/`[^`]+`/g, "")
    // Whole numbers only: a claimed "28" must not pass against a fact that says "287".
    const hayNums = new Set((hay.match(/\d+(?:\.\d+)?/g) ?? []).map(Number))
    for (const n of bodyNoIds.match(/\d+(?:\.\d+)?/g) ?? []) if (!hayNums.has(Number(n))) problems.push({ bullet: i, kind: "number-not-in-cited-facts", value: n })
    if (b.bucket === "action" && !cited.some((c) => c?.severity === "action")) problems.push({ bullet: i, kind: "action-without-action-fact" })
  })
  return problems
}

export interface Section { mode: "model" | "raw" | "quiet"; bullets: Array<{ text: string; bucket: Severity }>; problems: Problem[]; dropped: number }

/** Keep verified bullets, action first, max 10. Fall back to raw action facts if the model failed or >30% of bullets failed. */
export const BRIEF_CAP = 10

/**
 * Invariants (SDR-night-watch F3/F5, D1 "Invariants"):
 * - Every action fact and every `shown` FYI fact (drills) appears, as its own code-written text, uncapped. The model never phrases an action
 *   item, so log text can't steer it into downplaying one. This supersedes the earlier coverage guarantee.
 * - The model writes FYI bullets only, verified; they fill whatever room is left under BRIEF_CAP.
 */
export function assemble(facts: Fact[], bullets: Bullet[] | null, problems: Problem[]): Section {
  const actionItems = [
    ...facts.filter((f) => f.severity === "action").map((f) => ({ text: f.text, bucket: "action" as const })),
    ...facts.filter((f) => f.severity === "fyi" && f.shown).map((f) => ({ text: f.text, bucket: "fyi" as const })),
  ]
  const raw = (): Section => ({ mode: actionItems.length ? "raw" : "quiet", bullets: actionItems, problems, dropped: bullets?.length ?? 0 })
  if (!bullets || !bullets.length) return raw()
  const bad = new Set(problems.map((p) => p.bullet))
  if (bad.size / bullets.length > 0.3) return raw()
  const fyi = bullets
    .filter((b, i) => !bad.has(i) && b.bucket === "fyi")
    .map((b) => ({ text: b.text.replace(/\s*\(?\bF\d+(?:\s*,\s*F\d+)*\)?/g, "").trim(), bucket: "fyi" as const }))
    .slice(0, Math.max(0, BRIEF_CAP - actionItems.length))
  return { mode: fyi.length ? "model" : actionItems.length ? "raw" : "quiet", bullets: [...actionItems, ...fyi], problems, dropped: bad.size }
}

export type SecurityEventRow = { eventType?: string; sessionId?: string; inspector?: string }

/**
 * Security-log facts (SDR-night-watch F2): counts by event type only. Never reads `target` or `reason`
 * text: `target` holds the raw tripped input, which can be a canary token or a secret.
 * Canary, injection and exfiltration events are action; drill/probe sessions collapse to one FYI count.
 */
export function securityFacts(rows: SecurityEventRow[], unreadable: number): Array<Omit<Fact, "id">> {
  const drills = rows.filter((r) => DRILL_RE.test(r.sessionId ?? ""))
  const live = rows.filter((r) => !DRILL_RE.test(r.sessionId ?? ""))
  const by: Record<string, number> = {}
  for (const r of live) by[r.eventType ?? "unknown"] = (by[r.eventType ?? "unknown"] ?? 0) + 1
  const hot = live.filter((r) => r.eventType === "injection" || r.eventType === "exfiltration" || r.inspector === "CanaryInspector")
  const out: Array<Omit<Fact, "id">> = [{
    source: "security", severity: hot.length ? "action" : "fyi",
    text: `${live.length} security events: ${Object.entries(by).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}${hot.length ? ` (${hot.length} canary/injection/exfiltration)` : ""}`,
  }]
  if (drills.length) out.push({ source: "security", severity: "fyi", text: `${drills.length} security events from drill/probe sessions`, shown: true })
  if (unreadable) out.push({ source: "security", severity: "action", text: `security log: ${unreadable} event files unreadable` })
  return out
}

export type SpawnOut = { status: number | null; stdout?: string | null; stderr?: string | null; error?: Error }
const why = (r: SpawnOut) => (r.error?.message ?? r.stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 120) || `exit ${r.status}`

/** `systemctl --user --failed`. A check that didn't run (no user bus under cron, spawn error) is a warning, not "no failed units". */
export function systemdFact(r: SpawnOut): Omit<Fact, "id"> {
  if (r.error || r.status !== 0) return { source: "systemd", severity: "action", text: `systemd check on your-pai-host failed: ${why(r)}` }
  const failed = (r.stdout ?? "").trim()
  return failed
    ? { source: "systemd", severity: "action", text: `failed user units on your-pai-host: ${failed.split("\n").map((l) => l.split(/\s+/)[0]).join(", ")}` }
    : { source: "systemd", severity: "fyi", text: "no failed user units on your-pai-host" }
}

/** `systemctl is-active` over ssh. It exits 3 when a unit is inactive (stdout still has the states); 255 or a spawn error means ssh failed. */
export function ubullmFact(r: SpawnOut): Omit<Fact, "id"> {
  const u = (r.stdout ?? "").trim().split("\n")
  if (r.error || r.status === 255 || !u[0]) return { source: "systemd", severity: "action", text: `your-inference-host check failed: ${why(r)}` }
  const ok = r.status === 0 && u[0] === "active" && u[1] === "active"
  return { source: "systemd", severity: ok ? "fyi" : "action", text: `your-inference-host llama-server ${u[0]}, llama-server-fast ${u[1] || "unknown"}` }
}

/** Max age per your-inference-host-watch job before silence stops meaning "nothing changed": tripwire's backstop timer is daily, advisories weekly. */
export const UBULLM_WATCH_MAX_AGE_S: Record<string, number> = { tripwire: 2 * 86400, advisories: 8 * 86400 }
export const UBULLM_WATCH_CMD = "systemctl is-active your-inference-host-tripwire.path; for j in tripwire advisories; do echo \"$j $(cat /var/lib/your-inference-host-watch-status/$j 2>/dev/null || echo 0)\"; done"

/**
 * your-inference-host-watch only messages on change, so a dead job looks exactly like a quiet one. This is the check
 * that tells them apart: the tripwire path unit must be active and each job's last success recent.
 * Output of UBULLM_WATCH_CMD: the path unit's state, then "<job> <epoch>" per job (0 = never ran).
 */
export function ubullmWatchFact(r: SpawnOut, nowS: number): Omit<Fact, "id"> {
  const lines = (r.stdout ?? "").trim().split("\n")
  if (r.error || r.status === 255 || !lines[0]) return { source: "your-inference-host-watch", severity: "action", text: `your-inference-host-watch check failed: ${why(r)}` }
  const problems: string[] = []
  if (lines[0] !== "active") problems.push(`tripwire path unit ${lines[0]}`)
  for (const [job, maxAge] of Object.entries(UBULLM_WATCH_MAX_AGE_S)) {
    const at = Number(lines.find((l) => l.startsWith(`${job} `))?.split(" ")[1] ?? 0)
    if (!at) problems.push(`${job} never succeeded`)
    else if (nowS - at > maxAge) problems.push(`${job} last succeeded ${Math.floor((nowS - at) / 86400)}d ago`)
  }
  return problems.length
    ? { source: "your-inference-host-watch", severity: "action", text: `your-inference-host-watch silent for the wrong reason: ${problems.join("; ")}` }
    : { source: "your-inference-host-watch", severity: "fyi", text: "your-inference-host-watch tripwire + advisories healthy" }
}

// ── gathering (impure) ──

const PAI = process.env.PAI_DIR ?? join(process.env.HOME ?? "", ".claude", "PAI")
const OBS = join(PAI, "MEMORY", "OBSERVABILITY")

function tailJsonl<T>(path: string, maxBytes = 20_000_000): T[] {
  if (!existsSync(path)) return []
  const fd = openSync(path, "r")
  try {
    const size = fstatSync(fd).size
    const len = Math.min(size, maxBytes)
    const buf = Buffer.alloc(len)
    readSync(fd, buf, 0, len, size - len)
    const lines = buf.toString("utf-8").split("\n")
    if (len < size) lines.shift() // torn first line
    return lines.map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean) as T[]
  } finally { closeSync(fd) }
}
const tsOf = (r: any) => Date.parse(r.ts ?? r.timestamp ?? "")

export function collect(now: number): Fact[] {
  const since = now - DAY
  const recent = <T>(rows: T[]) => rows.filter((r) => tsOf(r) >= since)
  const facts: Array<Omit<Fact, "id">> = []

  const pulseRows = recent(tailJsonl<any>(join(PAI, "PULSE", "logs", "pulse-stdout.log"), 40_000_000))
  for (const r of pulseRows) if (r.level === "error") facts.push({ source: "pulse", severity: "action", text: `pulse error: ${String(r.msg).slice(0, 160)}` })
  const jobs = tallyJobs(pulseRows)
  facts.push(...jobFacts(jobs))
  try {
    const toml = readFileSync(join(PAI, "PULSE", "PULSE.toml"), "utf-8")
    let everRan: Set<string>
    try { everRan = new Set(Object.keys(JSON.parse(readFileSync(join(PAI, "PULSE", "state", "state.json"), "utf-8")).jobs ?? {})) }
    catch {
      // Unreadable state: treat every job as established, so a missing run still warns.
      everRan = new Set([...toml.matchAll(/^name\s*=\s*"([^"]+)"/gm)].map((m) => m[1]))
      facts.push({ source: "pulse", severity: "action", text: "pulse state.json unreadable: new jobs can't be told apart" })
    }
    facts.push(...missingRuns(toml, new Set(jobs.keys()), everRan, "night-watch"))
  } catch { facts.push({ source: "pulse", severity: "action", text: "PULSE.toml unreadable" }) }
  if (!pulseRows.length) facts.push({ source: "pulse", severity: "action", text: "pulse log: 0 rows in the last 24h" })

  facts.push(...alertFacts(recent(tailJsonl<AlertRow>(join(OBS, "alerts.jsonl")))))

  // One pretty-printed JSON file per event under SECURITY/<yyyy>/<mm>/; check this month and last (window may span both).
  const secRows: SecurityEventRow[] = []
  let secBad = 0
  const monthDir = (t: number) => { const d = new Date(t); return join(PAI, "MEMORY", "SECURITY", String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0")) }
  // Read at most SEC_CAP files, canary/injection/exfiltration names first, and say so when any are skipped:
  // a flood of benign blocks must not push a canary event out unseen.
  const SEC_CAP = 5000
  const secFiles: string[] = []
  for (const dir of new Set([monthDir(since), monthDir(now)])) {
    if (!existsSync(dir)) continue
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      try { if (f.startsWith("security-") && statSync(p).mtimeMs >= since) secFiles.push(p) } catch { secBad++ }
    }
  }
  const HOT_NAME = /canary|injection|exfiltration/i
  secFiles.sort((a, b) => Number(HOT_NAME.test(b)) - Number(HOT_NAME.test(a)))
  for (const p of secFiles.slice(0, SEC_CAP)) {
    try { const e = JSON.parse(readFileSync(p, "utf-8")); secRows.push({ eventType: e.eventType, sessionId: e.sessionId, inspector: e.inspector }) } catch { secBad++ }
  }
  facts.push(...securityFacts(secRows, secBad))
  if (secFiles.length > SEC_CAP) facts.push({ source: "security", severity: "action", text: `security log: ${secFiles.length - SEC_CAP} of ${secFiles.length} event files not read (cap ${SEC_CAP})` })

  const tf = recent(tailJsonl<any>(join(OBS, "tool-failures.jsonl")))
  const byTool: Record<string, number> = {}
  for (const r of tf) byTool[r.tool_name] = (byTool[r.tool_name] ?? 0) + 1
  facts.push({ source: "tool-failures", severity: "fyi", text: `${tf.length} tool failures: ${Object.entries(byTool).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}` })

  const inf = recent(tailJsonl<any>(join(OBS, "inference-calls.jsonl"), 30_000_000))
  const byCaller: Record<string, number> = {}
  for (const r of inf) { const k = `${r.caller ?? "unset"}(${r.backend})`; byCaller[k] = (byCaller[k] ?? 0) + 1 }
  facts.push({ source: "inference", severity: "fyi", text: `${inf.length} model calls by caller: ${Object.entries(byCaller).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(", ")}` })
  const failed = inf.filter((r) => r.success === false)
  if (failed.length) facts.push({ source: "inference", severity: failed.length >= 10 ? "action" : "fyi", text: `${failed.length} model calls failed` })

  const git = spawnSync("git", ["-C", join(PAI, ".."), "log", `--since=${new Date(since).toISOString()}`, "--pretty=%h %s"], { encoding: "utf-8", stdio: "pipe" })
  const commits = (git.stdout ?? "").trim().split("\n").filter(Boolean).filter((l) => !/nightly auto-commit/.test(l))
  facts.push({ source: "git", severity: "fyi", text: `${commits.length} commits in ~/.claude (excluding the nightly auto-commit)` })
  for (const c of commits.slice(0, 10)) facts.push({ source: "git", severity: "fyi", text: `commit ${c.slice(0, 140)}` })

  const W = join(PAI, "MEMORY", "WORK")
  if (existsSync(W)) for (const d of readdirSync(W)) {
    const p = join(W, d, "ISA.md")
    if (!existsSync(p) || statSync(p).mtimeMs < since) continue
    const head = readFileSync(p, "utf-8").slice(0, 1500)
    facts.push({ source: "isa", severity: "fyi", text: `ISA ${d} updated: phase ${head.match(/^phase:\s*(\S+)/m)?.[1] ?? "?"}, progress ${head.match(/^progress:\s*(\S+)/m)?.[1] ?? "?"}` })
  }

  facts.push(systemdFact(spawnSync("systemctl", ["--user", "--failed", "--no-legend", "--plain"], { encoding: "utf-8", stdio: "pipe" })))
  facts.push(ubullmFact(spawnSync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", "your-inference-host", "systemctl is-active llama-server llama-server-fast"], { encoding: "utf-8", stdio: "pipe", timeout: 15_000 })))
  facts.push(ubullmWatchFact(spawnSync("ssh", ["-o", "ConnectTimeout=5", "-o", "BatchMode=yes", "your-inference-host", UBULLM_WATCH_CMD], { encoding: "utf-8", stdio: "pipe", timeout: 15_000 }), Math.floor(now / 1000)))

  return numberFacts(facts)
}

export const SYSTEM_PROMPT = `You write the overnight section of a morning brief for the owner of a home AI server. You get numbered FACTS, each tagged [action] or [fyi]. Action facts are shown to the owner verbatim by code, so do not restate them. Write 1-3 bullets on notable [fyi] facts only (changes, not routine jobs). Skip quiet routine jobs. Rules: each bullet cites the fact ids it uses; its bucket is "action" only if it cites an [action] fact; never state a number, name, or identifier that is not in a cited fact; put job names, ISA slugs and commit hashes in backticks; state only what the facts say, with no guesses about causes, intent, or impact, and none of the words "likely", "potential", "suggests", "indicates", "due to", "because" (say what happened, not why); do not write fact ids inside the text. Reply as JSON.`
export const BULLET_SCHEMA = { type: "object", additionalProperties: false, required: ["bullets"], properties: { bullets: { type: "array", minItems: 1, maxItems: 10, items: { type: "object", additionalProperties: false, required: ["text", "facts", "bucket"], properties: { text: { type: "string" }, facts: { type: "array", minItems: 1, items: { type: "string" } }, bucket: { type: "string", enum: ["action", "fyi"] } } } } } }

export async function run(now: number, fetchImpl?: typeof fetch) {
  const facts = collect(now)
  const r = await localJson<{ bullets: Bullet[] }>({ tier: "standard", caller: "night-watch", system: SYSTEM_PROMPT, schema: BULLET_SCHEMA, maxTokens: 1500, temperature: 0.3, timeoutMs: 240_000, fetchImpl,
    user: facts.filter((f) => !f.shown).map((f) => `${f.id} [${f.severity}] [${f.source}] ${f.text}`).join("\n") })
  const bullets = r.ok ? r.value.bullets : null
  const problems = bullets ? verifyBullets(bullets, facts) : []
  const section = assemble(facts, bullets, problems)
  return { facts, section, model: r.ok ? { tokensIn: r.tokensIn, tokensOut: r.tokensOut, ms: r.ms } : { error: r.error, ms: r.ms } }
}

if (import.meta.main) {
  const now = Date.now()
  const out = await run(now)
  const date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now))
  if (process.argv.includes("--dry-run")) {
    console.log(`mode=${out.section.mode} facts=${out.facts.length} dropped=${out.section.dropped} ${JSON.stringify(out.model)}`)
    for (const b of out.section.bullets) console.log(`- [${b.bucket}] ${b.text}`)
    for (const p of out.section.problems) console.log(`  ! bullet ${p.bullet} ${p.kind} ${p.value ?? ""}`)
  } else {
    const dir = join(PAI, "MEMORY", "STATE", "night-watch")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${date}.json`), JSON.stringify({ date, generated_at: new Date(now).toISOString(), ...out }, null, 2))
    console.log(`[NightWatch] ${out.section.mode}: ${out.section.bullets.length} bullets (${out.section.dropped} dropped) → ${date}.json`)
  }
}
