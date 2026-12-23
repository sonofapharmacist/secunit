import { describe, expect, test } from "bun:test";
import { afterRun, attemptDir, classify, digestLine, GRADE_MARGIN_MIN, MAX_ATTEMPTS, pickNext, slugify, type Task, windowEnd } from "./lane";

const base: Task = {
  id: "t", prompt: "p", verify: "bun test", has_acceptance: false, max_wall_min: 25, priority: 0,
  enqueued_by: "test", enqueued_at: "2026-10-14T00:00:00Z", attempts: 0, status: "queued", history: [],
};
const T0 = Date.parse("2026-10-15T05:30:00Z");
const DL = T0 + 3.5 * 3_600_000;

describe("pickNext", () => {
  test("priority first, then oldest", () => {
    const tasks = [
      { ...base, id: "old-low", enqueued_at: "2026-10-01T00:00:00Z" },
      { ...base, id: "new-high", priority: 5, enqueued_at: "2026-10-10T00:00:00Z" },
      { ...base, id: "old-high", priority: 5, enqueued_at: "2026-10-02T00:00:00Z" },
    ];
    expect(pickNext(tasks, new Set(), T0, DL)?.id).toBe("old-high");
    expect(pickNext(tasks, new Set(["old-high"]), T0, DL)?.id).toBe("new-high");
  });
  test("skips done, parked, exhausted, and tasks that can't finish before the deadline", () => {
    const tasks = [
      { ...base, id: "done", status: "done" as const },
      { ...base, id: "parked", status: "parked" as const },
      { ...base, id: "spent", attempts: MAX_ATTEMPTS },
      { ...base, id: "long", max_wall_min: 60 },
      { ...base, id: "short", max_wall_min: 10 },
    ];
    const now = DL - (40 + GRADE_MARGIN_MIN) * 60_000; // 40 min of room left
    expect(pickNext(tasks, new Set(), now, DL)?.id).toBe("short");
    expect(pickNext(tasks, new Set(["short"]), now, DL)).toBeNull();
  });
});

describe("classify / afterRun", () => {
  test("green needs verify and acceptance, and a finished run: a cut-off run is a timeout even if it passes", () => {
    expect(classify({ infra: false, timedOut: false, verifyOk: true, acceptanceOk: null, typesOk: true })).toBe("green");
    expect(classify({ infra: false, timedOut: true, verifyOk: true, acceptanceOk: true, typesOk: true })).toBe("timeout");
    expect(classify({ infra: false, timedOut: false, verifyOk: true, acceptanceOk: false, typesOk: true })).toBe("red");
    expect(classify({ infra: false, timedOut: true, verifyOk: false, acceptanceOk: null, typesOk: true })).toBe("timeout");
    expect(classify({ infra: true, timedOut: false, verifyOk: true, acceptanceOk: true, typesOk: true })).toBe("infra");
  });
  test("two failures park a task; infra doesn't use an attempt", () => {
    let t = afterRun(base, "red", "2026-10-15", 100);
    expect([t.status, t.attempts]).toEqual(["queued", 1]);
    t = afterRun(t, "infra", "2026-10-16", 5);
    expect([t.status, t.attempts]).toEqual(["queued", 1]);
    t = afterRun(t, "timeout", "2026-10-17", 1500);
    expect([t.status, t.attempts]).toEqual(["parked", 2]);
    expect(afterRun(base, "green", "2026-10-15", 300).status).toBe("done");
    expect(t.history.map((h) => h.outcome)).toEqual(["red", "infra", "timeout"]);
  });
});

describe("type gate and cut-off runs", () => {
  const ok = { infra: false, timedOut: false, verifyOk: true, acceptanceOk: true };
  test("new type errors block green; an unjudgeable project doesn't", () => {
    expect(classify({ ...ok, typesOk: false })).toBe("red");
    expect(classify({ ...ok, timedOut: true, typesOk: false })).toBe("timeout");
    expect(classify({ ...ok, typesOk: null })).toBe("green");
  });
  test("a passing run that hit the time limit stays queued and resumes from its patch (2026-12-14 invisible-markdown)", () => {
    const outcome = classify({ ...ok, timedOut: true, typesOk: true });
    expect(outcome).toBe("timeout");
    const t = afterRun(base, outcome, "2026-12-14", 1503, "It ran out of time before finishing.");
    expect([t.status, t.attempts]).toEqual(["queued", 1]);
    expect(t.feedback).toContain("ran out of time");
    expect(digestLine({ date: "d", tasks: [{ id: "a", outcome, wall_s: 1503, timed_out: true, patch_lines: 3 }] })!.line).toContain("1 task, 0 green");
  });
});

describe("windowEnd", () => {
  test("later today, or tomorrow once passed (local time)", () => {
    const at = (h: number, m: number) => { const d = new Date(2026, 9, 15, h, m); return d; };
    expect(windowEnd(at(0, 30), "04:00")).toBe(new Date(2026, 9, 15, 4, 0).getTime());
    expect(windowEnd(at(4, 30), "04:00")).toBe(new Date(2026, 9, 16, 4, 0).getTime());
  });
});

describe("digestLine", () => {
  test("empty queue is silent; other skips are a quiet line", () => {
    expect(digestLine(null)).toBeNull();
    expect(digestLine({ date: "d", skipped: "empty queue", tasks: [] })).toBeNull();
    expect(digestLine({ date: "d", skipped: "prod busy", tasks: [] })?.notable).toBe(false);
  });
  test("green patches are notable; a failed restore is flagged", () => {
    const tasks = [{ id: "a", outcome: "green" as const, wall_s: 1, timed_out: false, patch_lines: 3 }, { id: "b", outcome: "red" as const, wall_s: 1, timed_out: false, patch_lines: 0 }];
    const ok = digestLine({ date: "2026-10-15", tasks, restore: { ok: true, detail: "" } })!;
    expect(ok.line).toContain("2 tasks, 1 green");
    expect(ok.notable).toBe(true);
    const bad = digestLine({ date: "2026-10-15", tasks: [], restore: { ok: false, detail: ":11434 serving nothing" } })!;
    expect(bad.line).toContain("prod restore failed");
    expect(bad.notable).toBe(true);
  });
});

test("each attempt gets its own results directory, so a row keeps its own patch (c6c1aab9)", () => {
  expect(attemptDir("t", () => false)).toBe("t");
  expect(attemptDir("t", (n) => n === "t" || n === "t.2")).toBe("t.3");
});

test("slugify", () => {
  expect(slugify("Fix the CSV --delim flag!")).toBe("fix-the-csv-delim-flag");
});
