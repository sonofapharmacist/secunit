/**
 * Night lane — verdicts. Green only means a patch passed its tests; whether it was worth having is
 * the reviewer's call, recorded here with `accept` / `reject`. The trial's kill rule (stop the lane
 * if under half its work gets used) reads from these, not from green counts.
 */

import type { Task } from "./lane";
import { isOpen, setStatus, type Finding } from "../lib/review-queue";

/** accepted = the lane's patch as written; edited = used after changes; reference = it failed or lost out, and the planner's own fix was used instead. */
export type VerdictKind = "accepted" | "edited" | "reference" | "rejected";
export interface Verdict { kind: VerdictKind; at: string; commit?: string; reason?: string }

/** Why this verdict can't be recorded, or null. */
export function verdictProblem(t: Task, v: Verdict): string | null {
  if (t.status === "queued") return `${t.id} is still queued; cancel it instead`;
  if (!t.history.length) return `${t.id} never ran, so there is nothing to judge`;
  if (v.kind === "rejected" && !v.reason?.trim()) return "reject needs --reason: it's what tells a bad patch from a bad task";
  if (v.kind !== "rejected" && !v.commit) return "accept needs --commit <sha>: the commit that has the fix";
  return null;
}

/**
 * The open findings an accept may close. The ids come from the planner's model, so one in another repo is
 * left open and reported: the accepted commit can't have fixed it (finding eb24be4e).
 */
export function closable(queue: Finding[], ids: string[], inTaskRepo: (f: Finding) => boolean): { close: Finding[]; elsewhere: Finding[] } {
  const open = queue.filter((f) => ids.includes(f.id) && isOpen(f.status));
  return { close: open.filter(inTaskRepo), elsewhere: open.filter((f) => !inTaskRepo(f)) };
}

/** Take back an earlier accept: reopen the findings it closed, and only those. Anything closed some other way stays closed. */
export function undoAccept(queue: Finding[], ids: string[], prior: Verdict | undefined, now: string): { queue: Finding[]; reopened: Finding[] } {
  if (!prior?.commit) return { queue, reopened: [] };
  const reopened = queue.filter((f) => ids.includes(f.id) && f.status === "fixed" && f.resolution?.by === "night-lane" && f.resolution.commit === prior.commit);
  for (const f of reopened) queue = setStatus(queue, f.id, "confirmed", { by: "night-lane" }, now);
  return { queue, reopened };
}

export interface LaneStats { accepted: number; edited: number; reference: number; rejected: number; parked: number; unreviewed: number; used: number; judged: number }

/**
 * used / judged is the rate. A parked task counts as judged without a verdict: the lane failed it twice.
 * Cancelled tasks without a verdict, and workspace (smoke/eval) tasks, aren't work anyone could use.
 */
export function laneStats(tasks: Task[]): LaneStats {
  const s: LaneStats = { accepted: 0, edited: 0, reference: 0, rejected: 0, parked: 0, unreviewed: 0, used: 0, judged: 0 };
  for (const t of tasks) {
    if (!t.repo) continue;
    if (t.verdict) s[t.verdict.kind]++;
    else if (t.status === "parked") s.parked++;
    else if (t.status === "done") s.unreviewed++;
  }
  s.used = s.accepted + s.edited;
  s.judged = s.used + s.reference + s.rejected + s.parked;
  return s;
}

export const MIN_JUDGED = 8; // below this the rate is noise
export const belowBar = (s: Pick<LaneStats, "used" | "judged">) => s.judged >= MIN_JUDGED && s.used / s.judged < 0.5;
export const rate = (s: Pick<LaneStats, "used" | "judged">) => (s.judged ? `${s.used}/${s.judged} used (${Math.round((100 * s.used) / s.judged)}%)` : "nothing judged yet");
