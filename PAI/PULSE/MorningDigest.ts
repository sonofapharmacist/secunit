#!/usr/bin/env bun
/**
 * PAI Pulse — morning digest (alerting ISA F5).
 *
 * One message at 07:00 covering the last 24 h: alerts by severity and source,
 * the nightly review tally plus the open queue, Pulse job failures, disk, the
 * doc-drift backlog, climb/confirm results, and dated commitments that are due.
 * An empty day still sends one line, so a missing digest means something broke.
 *
 * Due items (alerting ISA D5): any line containing `due: YYYY-MM-DD` in an open
 * ISA (MEMORY/WORK/<slug>/ISA.md) or an auto-memory note shows up on that date
 * and every day after, marked overdue, until the line is checked off ([x]) or
 * the marker is removed.
 *
 * Delivery: email when SMTP is configured (D3), otherwise a silent ntfy
 * message at priority 2. The digest is also written to
 * MEMORY/OBSERVABILITY/digests/YYYY-MM-DD.md.
 *
 *   bun MorningDigest.ts             # gather, deliver, archive
 *   bun MorningDigest.ts --dry-run   # print only
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "fs"
import { join } from "path"
import { spawnSync } from "child_process"
import { loadNotificationSettings, ntfyChannel } from "./NotifyChannels"
import { countByStatus, isOpen, loadQueue, type Status } from "../TOOLS/lib/review-queue"
import { digestLine, type LaneReport } from "../TOOLS/NightLane/lane"
import { SITE_RELEASE_RE, siteReleases } from "../TOOLS/NightWatch"

const DAY = 24 * 60 * 60_000

export interface AlertRow {
  ts: string
  title: string
  message: string
  severity: "P0" | "P1" | "P2"
  source?: string
  governor?: string
}

export interface DigestInput {
  now: number
  timeZone: string
  alerts: AlertRow[] // already limited to the last 24 h
  failingJobs: Array<{ name: string; failures: number; lastResult: string; lastRun: number | null }>
  reviewOpen: number
  reviewByStatus: Record<string, number>
  /** Review runs in the window that exited non-zero (MEMORY/STATE/code-review-runs.json, stamped by NightlyCodeReview). */
  reviewFailed: Array<{ label: string; exit: number }>
  diskPct: number | null
  docDrift: number | null
  results: Array<{ path: string; line: string }> // climb/confirm summaries written in the window
  due: DueItem[] // due today or overdue
  nightWatch: NightWatchState | null // MEMORY/STATE/night-watch/<date>.json, written 06:45 by TOOLS/NightWatch.ts
  nudge: NudgeState | null // MEMORY/STATE/nudge/<date>.json, written 06:50 by TOOLS/Nudge.ts
  nightLane: LaneReport | null // MEMORY/STATE/night-lane/<date>.json, written ~04:15 by TOOLS/NightLane/NightLane.ts
  pulseUrl?: string
}

export interface NightWatchState { mode: "model" | "raw" | "quiet"; bullets: Array<{ text: string; bucket: "action" | "fyi" }>; factsChecked?: number }

/** SDR-night-watch F1: a missing brief must never look like a quiet night. */
export const NW_MISSING = "⚠ No brief today: the 06:45 job crashed, hung, or didn't run (no state file for today)."
export interface NudgeState { slug: string | null; idle_days: number | null; step?: string; blocked_on_decision?: boolean }

export interface Digest {
  title: string
  markdown: string
  empty: boolean
}

export interface DueItem {
  date: string // YYYY-MM-DD
  text: string
  where: string // ISA slug or memory file
}

const DUE_RE = /\bdue:\s*(\d{4}-\d{2}-\d{2})\b/i
const CLOSED_PHASES = new Set(["complete", "abandoned", "superseded", "dropped"])

/** Lines with a `due:` marker on or before `today`, oldest first. Checked-off lines don't count. */
export function dueItems(files: Array<{ where: string; content: string }>, today: string): DueItem[] {
  const out: DueItem[] = []
  for (const f of files) {
    const phase = f.content.match(/^phase:\s*(\S+)/m)?.[1]
    if (phase && CLOSED_PHASES.has(phase)) continue
    for (const line of f.content.split("\n")) {
      // A marker inside `code` is an example of the convention, not a commitment.
      const m = line.replace(/`[^`]*`/g, "").match(DUE_RE)
      if (!m || m[1] > today || /^\s*[-*]\s*\[x\]/i.test(line)) continue
      let text = line.replace(DUE_RE, "").replace(/^\s*(?:[-*]\s*(?:\[[ ]\]\s*)?|#+\s*)/, "").replace(/\*\*/g, "").replace(/\s+/g, " ").replace(/\s*[(·—-]\s*\)?\s*$/, "").trim()
      // "ISC-23: <criterion> — <action> due: …" shows as "ISC-23: <action>"; the action is the thing that's due.
      const action = text.lastIndexOf(" — ")
      if (action > 0) text = `${text.match(/^(ISC-[\d.]+:\s*)/)?.[1] ?? ""}${text.slice(action + 3)}`.trim()
      out.push({ date: m[1], text: text.length > 140 ? text.slice(0, 139) + "…" : text, where: f.where })
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}

const DISK_WARN = 80
/** Sources that are activity, not news: logged, never summarized. */
export const CHATTER_SOURCES = new Set(["prompt-title"])

/** "2026-12-20 03:00 (6d ago)": a weekly job's old failure must not read as last night's. */
function lastRunText(at: number | null, now: number, timeZone: string): string {
  if (at === null) return "unknown"
  const when = new Date(at).toLocaleString("sv-SE", { timeZone, dateStyle: "short", timeStyle: "short" })
  const days = Math.floor((now - at) / DAY)
  return days > 0 ? `${when} (${days}d ago)` : when
}

export function buildDigest(d: DigestInput): Digest {
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: d.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(d.now))
  const pushed = d.alerts.filter((a) => a.severity !== "P2" && a.governor !== "dedup")
  const p2 = d.alerts.filter((a) => a.severity === "P2" && a.governor !== "dedup" && !CHATTER_SOURCES.has(a.source ?? ""))
  const tallies = p2.filter((a) => a.source === "nightly-review")
  const otherP2 = p2.filter((a) => a.source !== "nightly-review")

  const nwAction = d.nightWatch?.bullets.filter((b) => b.bucket === "action") ?? []
  const nudgeLine = d.nudge?.slug && d.nudge.step
    ? `🪨 **Nudge** (${d.nudge.slug}, idle ${d.nudge.idle_days}d): ${d.nudge.blocked_on_decision ? "decide: " : ""}${d.nudge.step}`
    : null
  const lane = digestLine(d.nightLane)

  const notable =
    pushed.length > 0 || otherP2.length > 0 || d.failingJobs.length > 0 || d.reviewFailed.length > 0 || d.results.length > 0 || d.due.length > 0 ||
    nwAction.length > 0 || d.nightWatch === null || (d.diskPct !== null && d.diskPct >= DISK_WARN) || !!lane?.notable
  const checked = d.nightWatch?.factsChecked !== undefined ? ` (${d.nightWatch.factsChecked} facts checked)` : ""

  const status = [
    d.diskPct !== null ? `disk ${d.diskPct}%` : "disk ?",
    `review queue ${d.reviewOpen} open`,
    d.docDrift !== null ? `doc drift ${d.docDrift}` : null,
  ].filter(Boolean).join(" · ")

  if (!notable) {
    const ran = tallies.length ? ` Nightly review ran (${tallies.length} repo${tallies.length === 1 ? "" : "s"}), nothing new.` : " Nightly review did not report."
    // A nudge is a suggestion, not news: it rides along on a quiet day without making it "notable".
    return { title: `PAI digest ${date}: quiet`, markdown: `Nothing needed you in the last 24 h.${ran} Night Watch: all quiet${checked}. ${status}.${d.pulseUrl ? ` [Pulse](${d.pulseUrl})` : ""}${nudgeLine ? `\n\n${nudgeLine}` : ""}${lane ? `\n\n${lane.line}` : ""}`, empty: true }
  }

  const out: string[] = []
  if (!d.nightWatch) {
    out.push("**Night Watch**", `- ${NW_MISSING}`, "")
  } else if (d.nightWatch.bullets.length) {
    // Action items are uncapped and already ordered first by NightWatch (F3); fyi is capped there.
    const nw = [...nwAction, ...d.nightWatch.bullets.filter((b) => b.bucket === "fyi")]
    out.push(`**Night Watch${d.nightWatch.mode === "raw" ? " (raw facts)" : ""}**`)
    for (const b of nw) out.push(`- ${b.bucket === "action" ? "⚠ " : ""}${b.text}`)
    out.push("")
  } else {
    out.push(`**Night Watch:** all quiet${checked}.`, "")
  }
  if (nudgeLine) out.push(nudgeLine, "")
  if (lane) out.push(lane.line, "")
  if (d.due.length) {
    out.push(`**Due (${d.due.length})**`)
    for (const i of d.due.slice(0, 10)) {
      const late = Math.round((Date.parse(date) - Date.parse(i.date)) / DAY)
      out.push(`- ${late > 0 ? `${late}d overdue` : "today"}: ${i.text} _(${i.where})_`)
    }
    if (d.due.length > 10) out.push(`- …and ${d.due.length - 10} more`)
    out.push("")
  }
  if (pushed.length) {
    // Site releases log twice each (held overnight, then released): one line for all of them; headlines are in Night Watch.
    const releases = siteReleases(pushed)
    const rest = pushed.filter((a) => !(a.source === "site-release" && SITE_RELEASE_RE.test(a.message)))
    out.push(`**Pushed or held (${pushed.length})**`)
    if (releases.size) out.push(`- 📰 site-release: ${releases.size} release${releases.size === 1 ? "" : "s"} (${pushed.length - rest.length} pings merged)`)
    for (const a of rest.slice(0, 15)) out.push(`- ${a.severity} ${a.source ?? "?"}: ${a.title}${a.governor && a.governor !== "send" ? ` _(${a.governor})_` : ""}`)
    if (rest.length > 15) out.push(`- …and ${rest.length - 15} more`)
    out.push("")
  }
  out.push("**Nightly review**")
  if (tallies.length) for (const t of tallies) out.push(`- ${t.title.replace(/^Nightly review: /, "")}: ${t.message}`)
  else out.push("- No run reported in the window.")
  for (const f of d.reviewFailed) out.push(`- ⚠ ${f.label}: review FAILED (exit ${f.exit}), not reviewed; see \`bun PAI/TOOLS/CodeReviewStatus.ts\``)
  const statusCounts = Object.entries(d.reviewByStatus).filter(([k, n]) => n > 0 && isOpen(k as Status)).map(([k, n]) => `${k} ${n}`).join(", ")
  out.push(`- Queue: ${d.reviewOpen} open${statusCounts ? ` (${statusCounts})` : ""}`)
  out.push("")
  if (d.failingJobs.length) {
    out.push("**Pulse jobs failing**")
    for (const j of d.failingJobs) out.push(`- ${j.name}: ${j.failures} consecutive (${j.lastResult}), last run ${lastRunText(j.lastRun, d.now, d.timeZone)}`)
    out.push("")
  }
  if (d.results.length) {
    out.push("**Results**")
    for (const r of d.results.slice(0, 8)) out.push(`- ${r.path}: ${r.line}`)
    out.push("")
  }
  if (otherP2.length) {
    const bySource = new Map<string, number>()
    for (const a of otherP2) {
      const key = a.source ?? `"${a.title.slice(0, 40)}"`
      bySource.set(key, (bySource.get(key) ?? 0) + 1)
    }
    out.push(`**Other notices (${otherP2.length})**`)
    for (const [src, n] of [...bySource].sort((x, y) => y[1] - x[1]).slice(0, 10)) out.push(`- ${src}: ${n}`)
    out.push("")
  }
  out.push(`_${status}${d.diskPct !== null && d.diskPct >= DISK_WARN ? " ⚠ disk high" : ""}_`)
  if (d.pulseUrl) out.push(`[Pulse](${d.pulseUrl})`)
  return { title: `PAI digest ${date}`, markdown: out.join("\n"), empty: false }
}

// ── gathering (impure) ──

const PAI = process.env.PAI_DIR ?? join(process.env.HOME ?? "~", ".claude", "PAI")

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return []
  const rows: T[] = []
  for (const line of readFileSync(path, "utf-8").split("\n")) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line)) } catch { /* skip torn line */ }
  }
  return rows
}

/** Open ISAs, PROJECTS_TODO.md, per-project backlogs (KNOWLEDGE/Projects/**\/*.md, subfolders included) and auto-memory notes (~/.claude/projects/<project>/memory/*.md). */
function dueSources(): Array<{ where: string; content: string }> {
  const files: Array<{ where: string; content: string }> = []
  const read = (path: string, where: string) => { try { files.push({ where, content: readFileSync(path, "utf-8") }) } catch { /* unreadable */ } }
  read(join(PAI, "USER", "PROJECTS", "PROJECTS_TODO.md"), "PROJECTS_TODO")
  const backlogs = join(PAI, "MEMORY", "KNOWLEDGE", "Projects")
  // Recursive: notes grouped by area (e.g. Projects/home/) carry due markers too.
  if (existsSync(backlogs)) for (const name of readdirSync(backlogs, { recursive: true, encoding: "utf-8" })) if (name.endsWith(".md")) read(join(backlogs, name), `Projects/${name}`)
  const work = join(PAI, "MEMORY", "WORK")
  if (existsSync(work)) for (const slug of readdirSync(work)) {
    const p = join(work, slug, "ISA.md")
    if (existsSync(p)) read(p, slug)
  }
  const projects = join(PAI, "..", "projects")
  if (existsSync(projects)) for (const proj of readdirSync(projects)) {
    const mem = join(projects, proj, "memory")
    if (!existsSync(mem)) continue
    for (const name of readdirSync(mem)) if (name.endsWith(".md") && name !== "MEMORY.md") read(join(mem, name), `memory/${name}`)
  }
  return files
}

function diskPct(): number | null {
  const r = spawnSync("df", ["--output=pcent", "/"], { encoding: "utf-8", stdio: "pipe" })
  const m = r.stdout?.match(/(\d+)%/)
  return m ? Number(m[1]) : null
}

function recentResults(since: number): Array<{ path: string; line: string }> {
  const out: Array<{ path: string; line: string }> = []
  const work = join(PAI, "MEMORY", "WORK")
  if (!existsSync(work)) return out
  for (const isa of readdirSync(work)) {
    const dir = join(work, isa)
    let subs: string[] = []
    try { subs = readdirSync(dir) } catch { continue }
    for (const sub of subs) {
      for (const name of ["confirm-summary.jsonl", "proposals.jsonl"]) {
        const p = join(dir, sub, name)
        if (!existsSync(p) || statSync(p).mtimeMs < since) continue
        const last = readJsonl<Record<string, unknown>>(p).at(-1)
        const verdict = last ? String(last.verdict ?? last.reason ?? last.summary ?? "").slice(0, 200) : ""
        out.push({ path: `${sub}/${name}`, line: verdict || "updated" })
      }
    }
  }
  return out
}

/** Names of [[job]] blocks not set to enabled = false. Only the two keys matter here. */
export function enabledJobs(toml: string): Set<string> {
  const out = new Set<string>()
  for (const block of toml.split(/^\[\[job\]\]\s*$/m).slice(1)) {
    const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1]
    if (name && !/^enabled\s*=\s*false\b/m.test(block)) out.add(name)
  }
  return out
}

/** Enabled jobs with failures. lastFailure (e.g. "outage, exit 4") says which kind; states written before 2026-12-15 only have lastResult. */
export function failingFromState(state: { jobs?: Record<string, any> }, enabled: Set<string>): DigestInput["failingJobs"] {
  return Object.entries<any>(state.jobs ?? {})
    .filter(([name, j]) => enabled.has(name) && (j.consecutiveFailures ?? 0) > 0)
    .map(([name, j]) => ({ name, failures: j.consecutiveFailures, lastResult: String(j.lastFailure ?? j.lastResult ?? "?"), lastRun: typeof j.lastRun === "number" ? j.lastRun : null }))
}

export function gather(now: number): DigestInput {
  const since = now - DAY
  const alerts = readJsonl<AlertRow>(join(PAI, "MEMORY", "OBSERVABILITY", "alerts.jsonl")).filter((a) => Date.parse(a.ts) >= since)

  let failingJobs: DigestInput["failingJobs"] = []
  try {
    const state = JSON.parse(readFileSync(join(PAI, "PULSE", "state", "state.json"), "utf-8"))
    // Disabled jobs keep stale failure counts in state; only enabled ones are news.
    const enabled = enabledJobs(readFileSync(join(PAI, "PULSE", "PULSE.toml"), "utf-8"))
    failingJobs = failingFromState(state, enabled)
  } catch { /* no state yet */ }

  const queue = loadQueue(join(PAI, "MEMORY", "STATE", "code-review-queue.jsonl"))
  const byStatus = countByStatus(queue) as Record<string, number>

  let docDrift: number | null = null
  try {
    const q = JSON.parse(readFileSync(join(PAI, "MEMORY", "STATE", "doc-semantic-queue.json"), "utf-8"))
    docDrift = Array.isArray(q) ? q.length : null
  } catch { /* none */ }

  const today = new Intl.DateTimeFormat("en-CA", { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now))
  // Today's file only: yesterday's brief is stale news. A missing Night Watch file renders as NW_MISSING (SDR F1).
  const state = (dir: string): any => {
    try { return JSON.parse(readFileSync(join(PAI, "MEMORY", "STATE", dir, `${today}.json`), "utf-8")) } catch { return null }
  }

  return {
    now,
    nightWatch: (() => {
      const s = state("night-watch")
      if (!s?.section) return null
      return { ...(s.section as NightWatchState), factsChecked: Array.isArray(s.facts) ? s.facts.length : undefined }
    })(),
    nudge: state("nudge") as NudgeState | null,
    nightLane: state("night-lane") as LaneReport | null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    alerts,
    failingJobs,
    reviewOpen: queue.filter((f) => isOpen(f.status)).length,
    reviewByStatus: byStatus,
    reviewFailed: (() => {
      try {
        const runs = JSON.parse(readFileSync(join(PAI, "MEMORY", "STATE", "code-review-runs.json"), "utf-8")) as Record<string, { at: string; exit: number }>
        return Object.entries(runs)
          .filter(([, r]) => r.exit !== 0 && Date.parse(r.at) >= since)
          .map(([label, r]) => ({ label, exit: r.exit }))
      } catch { return [] }
    })(),
    diskPct: diskPct(),
    docDrift,
    results: recentResults(since),
    due: dueItems(dueSources(), today),
    pulseUrl: process.env.PAI_PULSE_URL,
  }
}

// ── delivery ──

async function deliver(d: Digest): Promise<string> {
  // Email (D3) lands here once SMTP is configured; until then, silent ntfy.
  const ntfy = ntfyChannel(loadNotificationSettings().ntfy ?? {}, process.env)
  if (!ntfy) return "none (no channel configured; archived only)"
  await ntfy.send({ title: d.title, message: d.markdown, severity: "P2", source: "morning-digest", id: "digest", markdown: true })
  return ntfy.name
}

if (import.meta.main) {
  const now = Date.now()
  const digest = buildDigest(gather(now))
  if (process.argv.includes("--dry-run")) {
    console.log(`${digest.title}\n\n${digest.markdown}`)
    process.exit(0)
  }
  const dir = join(PAI, "MEMORY", "OBSERVABILITY", "digests")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${digest.title.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "undated"}.md`)
  writeFileSync(file, `# ${digest.title}\n\n${digest.markdown}\n`)
  const via = await deliver(digest)
  console.log(`[MorningDigest] ${digest.empty ? "quiet day" : "digest"} → ${via}; archived ${file}`)
}
