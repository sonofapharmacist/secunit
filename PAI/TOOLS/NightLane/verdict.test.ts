import { describe, expect, test } from "bun:test";
import { digestLine, type Task } from "./lane";
import { belowBar, closable, laneStats, undoAccept, verdictProblem, type Verdict } from "./verdict";
import { isOpen, setStatus, type Finding } from "../lib/review-queue";

const t = (over: Partial<Task> = {}): Task => ({ id: "t", repo: "/r", prompt: "p", verify: "v", has_acceptance: true, max_wall_min: 25, priority: 0,
  enqueued_by: "x", enqueued_at: "d", attempts: 1, status: "done", history: [{ date: "d", outcome: "green", wall_s: 1 }], ...over });
const v = (kind: Verdict["kind"], over: Partial<Verdict> = {}): Verdict => ({ kind, at: "d", ...over });

describe("verdictProblem", () => {
  test("accept needs a commit, reject needs a reason", () => {
    expect(verdictProblem(t(), v("accepted"))).toContain("--commit");
    expect(verdictProblem(t(), v("reference"))).toContain("--commit");
    expect(verdictProblem(t(), v("rejected", { reason: " " }))).toContain("--reason");
    expect(verdictProblem(t(), v("edited", { commit: "abc" }))).toBeNull();
    expect(verdictProblem(t(), v("rejected", { reason: "wrong spec" }))).toBeNull();
  });
  test("a task still queued, or never run, can't be judged", () => {
    expect(verdictProblem(t({ status: "queued" }), v("accepted", { commit: "a" }))).toContain("queued");
    expect(verdictProblem(t({ status: "cancelled", history: [] }), v("accepted", { commit: "a" }))).toContain("never ran");
  });
});

describe("findings follow the verdict", () => {
  const f = (id: string, repo = "here"): Finding => ({ id, repo, severity: "low", file: "x.ts", line: 1, description: "d", created_at: "d", status: "new", resolved: false, first_seen: "d", last_seen: "d", times_seen: 1 });
  const here = (x: Finding) => x.repo === "here";
  test("accept closes the task's own open findings, never another repo's (eb24be4e)", () => {
    const q = setStatus([f("aaaaaaaa"), f("bbbbbbbb", "other"), f("cccccccc"), f("dddddddd")], "dddddddd", "false_positive", { by: "gp", reason: "r" }, "d");
    const r = closable(q, ["aaaaaaaa", "bbbbbbbb", "dddddddd"], here);
    expect([r.close.map((x) => x.id), r.elsewhere.map((x) => x.id)]).toEqual([["aaaaaaaa"], ["bbbbbbbb"]]);
  });
  test("undoing an accept reopens what it closed and nothing else (588be183)", () => {
    let q = [f("aaaaaaaa"), f("bbbbbbbb"), f("cccccccc")];
    q = setStatus(q, "aaaaaaaa", "fixed", { by: "night-lane", commit: "c1" }, "d");
    q = setStatus(q, "bbbbbbbb", "fixed", { by: "gp", commit: "c1" }, "d");
    q = setStatus(q, "cccccccc", "fixed", { by: "night-lane", commit: "c2" }, "d");
    const ids = q.map((x) => x.id);
    const r = undoAccept(q, ids, v("accepted", { commit: "c1" }), "d");
    expect(r.reopened.map((x) => x.id)).toEqual(["aaaaaaaa"]);
    expect(r.queue.map((x) => isOpen(x.status))).toEqual([true, false, false]);
    expect(undoAccept(q, ids, v("rejected", { reason: "x" }), "d").reopened).toEqual([]);
    expect(undoAccept(q, ids, undefined, "d").reopened).toEqual([]);
  });
});

describe("laneStats", () => {
  test("parked and reference count against the lane; unreviewed, cancelled and workspace tasks don't count", () => {
    const s = laneStats([t({ verdict: v("accepted") }), t({ verdict: v("edited") }), t({ verdict: v("rejected") }), t({ status: "parked", verdict: v("reference") }),
      t({ status: "parked" }), t(), t({ status: "cancelled" }), t({ repo: undefined, verdict: v("accepted") })]);
    expect([s.used, s.judged, s.unreviewed]).toEqual([2, 5, 1]);
  });
  test("the 50% bar waits for enough verdicts", () => {
    expect(belowBar({ used: 0, judged: 7 })).toBe(false);
    expect(belowBar({ used: 3, judged: 8 })).toBe(true);
    expect(belowBar({ used: 4, judged: 8 })).toBe(false);
  });
});

describe("digest", () => {
  const base = { date: "d", restore: { ok: true, detail: "" } };
  test("a twice-failed task with a fallback is worth a look even with nothing green", () => {
    const d = digestLine({ ...base, tasks: [{ id: "t", outcome: "red", wall_s: 1, timed_out: false, patch_lines: 1, fallback: true }], stats: { used: 2, judged: 9, unreviewed: 0 } });
    expect(d?.notable).toBe(true);
    expect(d?.line).toContain("1 failed twice; the planner's own fix is ready");
    expect(d?.line).toContain("⚠ **Under half the lane's work gets used:** 2/9 used (22%)");
  });
  test("reports from before verdicts existed still render", () => {
    expect(digestLine({ ...base, tasks: [{ id: "t", outcome: "green", wall_s: 1, timed_out: false, patch_lines: 1 }] })?.line).not.toContain("All-time");
  });
});
