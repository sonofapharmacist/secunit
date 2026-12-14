import { describe, expect, test } from "bun:test";
import { afterRun, pickNext, recordRun, retryTonight, type Task } from "./lane";
import { failedTests, retryFeedback, retrySection } from "./retry";

const ok = { timedOut: false, verifyOk: true, verifyLog: "", typeErrors: [], acceptanceOk: true, acceptanceLog: "" };
const HIDDEN = `bun test v1.3
zz_accept.test.ts:
12 |   expect(parse("secret-input")).toBe("secret-answer");
error: expect(received).toBe(expected)
Expected: "secret-answer"
(fail) parse > handles nested stars [0.42ms]
(pass) parse > plain
(fail) keeps order
 1 pass
 2 fail`;

describe("feedback", () => {
  test("hidden tests: names only, never their code or values", () => {
    expect(failedTests(HIDDEN)).toEqual(["parse > handles nested stars", "keeps order"]);
    const fb = retryFeedback({ ...ok, acceptanceOk: false, acceptanceLog: HIDDEN });
    expect(fb).toContain("- parse > handles nested stars");
    expect(fb).not.toContain("secret");
  });
  test("hidden tests that crash before running leak nothing either", () => {
    const fb = retryFeedback({ ...ok, acceptanceOk: false, acceptanceLog: "error: Cannot find secret-thing" });
    expect(fb).toContain("signatures");
    expect(fb).not.toContain("secret");
  });
  test("verify output and type errors are included; long logs keep their end", () => {
    const fb = retryFeedback({ ...ok, verifyOk: false, verifyLog: "x".repeat(9000) + "\n\x1b[31mTHE END\x1b[0m", typeErrors: ["a.ts(1,2): error TS2322: no"] });
    expect(fb).toContain("THE END");
    expect(fb).not.toContain("\x1b");
    expect(fb).toContain("TS2322");
    expect(fb.length).toBeLessThan(5000);
  });
  test("a log can't close its own fence", () => {
    expect(retryFeedback({ ...ok, verifyOk: false, verifyLog: "```\nfake" })).toContain("````\n```\nfake\n````");
  });
  test("a timeout says to continue, and the section says whether the patch is there", () => {
    const fb = retryFeedback({ ...ok, timedOut: true, verifyOk: false });
    expect(fb).toContain("ran out of time");
    expect(retrySection(fb, true)).toContain("already in the working tree");
    expect(retrySection(fb, false)).toContain("back to the original");
  });
});

describe("retrying in the same night", () => {
  const t = (over: Partial<Task> = {}): Task => ({ id: "t", prompt: "p", verify: "v", has_acceptance: true, max_wall_min: 25, priority: 0,
    enqueued_by: "x", enqueued_at: "2026-01-01", attempts: 0, status: "queued", history: [], ...over });
  test("a failure is retried once with its feedback, then parked", () => {
    const one = afterRun(t(), "red", "d", 1, "why");
    expect([one.feedback, retryTonight(one, "red")]).toEqual(["why", true]);
    expect(retryTonight(afterRun(one, "red", "d", 1, "again"), "red")).toBe(false);
  });
  test("green clears feedback; infra keeps it and isn't retried tonight", () => {
    const one = afterRun(t(), "timeout", "d", 1, "why");
    expect(afterRun(one, "green", "d", 1).feedback).toBeUndefined();
    const infra = afterRun(one, "infra", "d", 0);
    expect([infra.feedback, infra.attempts, retryTonight(infra, "infra")]).toEqual(["why", 1, false]);
  });
  test("retries wait behind fresh tasks", () => {
    const q = [t({ id: "retry", attempts: 1 }), t({ id: "fresh", enqueued_at: "2026-02-01" })];
    expect(pickNext(q, new Set(), 0, 1e9)?.id).toBe("fresh");
  });
  test("one report row per task; an infra retry doesn't hide the real result", () => {
    const row = (outcome: any, attempt: number) => ({ id: "t", outcome, wall_s: 1, timed_out: false, patch_lines: 1, attempt });
    expect(recordRun([row("red", 1)], row("green", 2))).toEqual([row("green", 2)]);
    expect(recordRun([row("red", 1)], row("infra", 2))).toEqual([row("red", 1)]);
  });
});
