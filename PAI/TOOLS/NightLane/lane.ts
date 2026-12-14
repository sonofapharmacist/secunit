/**
 * Night lane — pure logic (no I/O), unit-tested in lane.test.ts.
 * Design: MEMORY/WORK/20261014-night-lane/DESIGN.md
 */

import { belowBar, rate, type LaneStats, type Verdict } from "./verdict";

export type TaskStatus = "queued" | "done" | "parked" | "cancelled";
export type Outcome = "green" | "red" | "timeout" | "infra";

export interface Task {
  id: string;
  repo?: string;           // git repo (allowlisted); snapshot of base_commit, optionally limited to paths
  base_commit?: string;
  paths?: string[];
  workspace?: string;      // OR: a plain directory copied into the queue at enqueue (eval tasks)
  prompt: string;
  verify: string;          // must exit 0, run offline
  acceptance_cmd?: string; // run after overlaying queue/<id>/acceptance/; defaults to verify
  has_acceptance: boolean;
  setup?: string;          // dependency install, run with network before the agent starts
  max_wall_min: number;
  priority: number;
  enqueued_by: string;
  enqueued_at: string;
  attempts: number;
  status: TaskStatus;
  history: Array<{ date: string; outcome: Outcome; wall_s: number }>;
  feedback?: string;       // what was wrong with the last failed attempt (retry.ts); its patch is queue/<id>/prior.patch
  finding_ids?: string[];  // review findings this task fixes; accepting it closes them
  reference_types?: string; // type-gate result for the planner's own fix, queue/<id>/reference.patch
  verdict?: Verdict;
}

export const MAX_ATTEMPTS = 2;
/** Grading after the agent stops must fit before the deadline: verify + types + acceptance timeouts, plus slack. */
export const GRADE_MARGIN_MIN = 27; // covers types (4) + verify (10) + acceptance (10) timeouts + slack

/** Highest priority first, then fewest attempts (so retries wait behind fresh tasks), then oldest. Only tasks that can finish before the deadline. */
export function pickNext(tasks: Task[], taken: Set<string>, now: number, deadline: number): Task | null {
  const eligible = tasks
    .filter((t) => t.status === "queued" && t.attempts < MAX_ATTEMPTS && !taken.has(t.id))
    .filter((t) => now + (t.max_wall_min + GRADE_MARGIN_MIN) * 60_000 <= deadline)
    .sort((a, b) => b.priority - a.priority || a.attempts - b.attempts || a.enqueued_at.localeCompare(b.enqueued_at));
  return eligible[0] ?? null;
}

/**
 * green: verify (and acceptance, when present) exit 0 and the patch adds no type errors (typesOk null =
 * the project can't be typechecked). A timed-out run that passes counts as green; outcomeLabel marks it.
 */
export function classify(r: { infra: boolean; timedOut: boolean; verifyOk: boolean; acceptanceOk: boolean | null; typesOk: boolean | null }): Outcome {
  if (r.infra) return "infra";
  if (r.verifyOk && r.acceptanceOk !== false && r.typesOk !== false) return "green";
  return r.timedOut ? "timeout" : "red";
}

/** "green*" = passed, but the agent was cut off before it finished: review that patch more closely. */
export function outcomeLabel(t: { outcome: Outcome; timed_out: boolean }): string {
  return t.outcome === "green" && t.timed_out ? "green*" : t.outcome;
}

/**
 * Infra failures aren't the model's fault: they don't use up an attempt, and they say nothing about
 * the patch, so earlier feedback stays. Any other outcome replaces it.
 */
export function afterRun(t: Task, outcome: Outcome, date: string, wall_s: number, feedback?: string): Task {
  const attempts = outcome === "infra" ? t.attempts : t.attempts + 1;
  const status: TaskStatus = outcome === "green" ? "done" : attempts >= MAX_ATTEMPTS ? "parked" : "queued";
  return { ...t, attempts, status, feedback: outcome === "infra" ? t.feedback : feedback, history: [...t.history, { date, outcome, wall_s: Math.round(wall_s) }] };
}

/** Retry tonight? Only after a real failure: retrying an infra failure would spin, as it costs no attempt. */
export function retryTonight(after: Task, outcome: Outcome): boolean {
  return outcome !== "infra" && after.status === "queued";
}

/** One report row per task: a retry replaces its first attempt's row, unless the retry never got a fair run. */
export function recordRun(rows: LaneReport["tasks"], row: LaneReport["tasks"][number]): LaneReport["tasks"] {
  if (row.outcome === "infra" && rows.some((r) => r.id === row.id)) return rows;
  return [...rows.filter((r) => r.id !== row.id), row];
}

/** Results directory for one attempt: the task id, then id.2, id.3 ... It never moves, so a report row can't end up pointing at another attempt's patch. */
export function attemptDir(id: string, exists: (name: string) => boolean): string {
  if (!exists(id)) return id;
  for (let n = 2; ; n++) if (!exists(`${id}.${n}`)) return `${id}.${n}`;
}

/** The window's end as epoch ms: today's local HH:MM if still ahead of `now`, otherwise tomorrow's. */
export function windowEnd(now: Date, hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const end = new Date(now);
  end.setHours(h, m, 0, 0);
  if (end.getTime() <= now.getTime()) end.setDate(end.getDate() + 1);
  return end.getTime();
}

export interface LaneReport {
  date: string;
  skipped?: string;        // why nothing ran; "empty queue" renders nothing in the digest
  started?: string;
  ended?: string;
  tasks: Array<{ id: string; outcome: Outcome; wall_s: number; timed_out: boolean; patch_lines: number; types?: string; attempt?: number; fallback?: boolean; dir?: string }>; // dir: this attempt's results, under results/<date>/
  restore?: { ok: boolean; detail: string };
  stats?: Pick<LaneStats, "used" | "judged" | "unreviewed">; // all-time, as of this run
  planner?: { findings: number; enqueued: string[]; rejected: number; deferred?: number; setup_failed?: number; error?: string };
}

/** " Planner: 2 queued from 5 findings." or "" when the planner didn't run or saw nothing. */
function plannerNote(p: LaneReport["planner"]): string {
  if (!p) return "";
  if (p.error) return ` ⚠ planner: ${p.error}.`;
  if (!p.findings) return "";
  return ` Planner: ${p.enqueued.length} queued from ${p.findings} finding${p.findings === 1 ? "" : "s"}${p.rejected ? `, ${p.rejected} draft${p.rejected === 1 ? "" : "s"} rejected` : ""}${p.deferred ? `, ${p.deferred} held for a later night` : ""}${p.setup_failed ? ` (${p.setup_failed} because the dependency install failed)` : ""}.`;
}

/** One digest line (or null for a night with nothing to say). Restore trouble is flagged. */
export function digestLine(r: LaneReport | null): { line: string; notable: boolean } | null {
  if (!r) return null;
  const pn = plannerNote(r.planner);
  if (r.skipped) {
    if (r.skipped === "empty queue") return pn ? { line: `🌙 **Night lane:** nothing to run.${pn}`, notable: !!r.planner?.error } : null;
    return { line: `🌙 **Night lane:** skipped (${r.skipped}).${pn}`, notable: false };
  }
  const green = r.tasks.filter((t) => t.outcome === "green").length;
  const cut = r.tasks.filter((t) => outcomeLabel(t) === "green*").length;
  const restoreBad = r.restore && !r.restore.ok;
  const head = r.tasks.length
    ? `${r.tasks.length} task${r.tasks.length === 1 ? "" : "s"}, ${green} green${cut ? ` (${cut} cut off at the time limit, review closely)` : ""}`
    : "ran, no tasks fit the window";
  const restore = restoreBad ? ` ⚠ **prod restore failed:** ${r.restore!.detail}` : "";
  const fb = r.tasks.filter((t) => t.fallback).length;
  const fallback = fb ? ` ${fb} failed twice; the planner's own fix is ready instead.` : "";
  const st = r.stats;
  const stats = st?.judged ? ` ${belowBar(st) ? "⚠ **Under half the lane's work gets used:** " : "All-time: "}${rate(st)}.` : "";
  return { line: `🌙 **Night lane:** ${head}. Review: \`bun TOOLS/NightLane/NightLane.ts report ${r.date}\`.${fallback}${stats}${pn}${restore}`, notable: green > 0 || fb > 0 || !!restoreBad };
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}
