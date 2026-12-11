/**
 * Night lane — pure logic (no I/O), unit-tested in lane.test.ts.
 * Design: MEMORY/WORK/20261014-night-lane/DESIGN.md
 */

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
}

export const MAX_ATTEMPTS = 2;
/** Grading after the agent stops must fit before the deadline: verify + acceptance timeouts, plus slack. */
export const GRADE_MARGIN_MIN = 22; // covers verify (10) + acceptance (10) timeouts + slack

/** Highest priority first, then oldest. Only tasks that can finish before the deadline. */
export function pickNext(tasks: Task[], taken: Set<string>, now: number, deadline: number): Task | null {
  const eligible = tasks
    .filter((t) => t.status === "queued" && t.attempts < MAX_ATTEMPTS && !taken.has(t.id))
    .filter((t) => now + (t.max_wall_min + GRADE_MARGIN_MIN) * 60_000 <= deadline)
    .sort((a, b) => b.priority - a.priority || a.enqueued_at.localeCompare(b.enqueued_at));
  return eligible[0] ?? null;
}

/** green: verify (and acceptance, when present) exit 0. A timed-out run with green tests counts as green. */
export function classify(r: { infra: boolean; timedOut: boolean; verifyOk: boolean; acceptanceOk: boolean | null }): Outcome {
  if (r.infra) return "infra";
  if (r.verifyOk && r.acceptanceOk !== false) return "green";
  return r.timedOut ? "timeout" : "red";
}

/** Infra failures aren't the model's fault: they don't use up an attempt. */
export function afterRun(t: Task, outcome: Outcome, date: string, wall_s: number): Task {
  const attempts = outcome === "infra" ? t.attempts : t.attempts + 1;
  const status: TaskStatus = outcome === "green" ? "done" : attempts >= MAX_ATTEMPTS ? "parked" : "queued";
  return { ...t, attempts, status, history: [...t.history, { date, outcome, wall_s: Math.round(wall_s) }] };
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
  tasks: Array<{ id: string; outcome: Outcome; wall_s: number; timed_out: boolean; patch_lines: number }>;
  restore?: { ok: boolean; detail: string };
  planner?: { findings: number; enqueued: string[]; rejected: number; error?: string };
}

/** " Planner: 2 queued from 5 findings." or "" when the planner didn't run or saw nothing. */
function plannerNote(p: LaneReport["planner"]): string {
  if (!p) return "";
  if (p.error) return ` ⚠ planner: ${p.error}.`;
  if (!p.findings) return "";
  return ` Planner: ${p.enqueued.length} queued from ${p.findings} finding${p.findings === 1 ? "" : "s"}${p.rejected ? `, ${p.rejected} draft${p.rejected === 1 ? "" : "s"} rejected` : ""}.`;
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
  const restoreBad = r.restore && !r.restore.ok;
  const head = r.tasks.length
    ? `${r.tasks.length} task${r.tasks.length === 1 ? "" : "s"}, ${green} green`
    : "ran, no tasks fit the window";
  const restore = restoreBad ? ` ⚠ **prod restore failed:** ${r.restore!.detail}` : "";
  return { line: `🌙 **Night lane:** ${head}. Review: \`bun TOOLS/NightLane/NightLane.ts report ${r.date}\`.${pn}${restore}`, notable: green > 0 || !!restoreBad };
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
}
