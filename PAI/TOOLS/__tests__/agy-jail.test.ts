import { describe, expect, test } from "bun:test";
import { GEMINI_FALLBACK_MODEL, isModelUnavailable, runJailedWithFallback, type JailResult, finalText, noAnswerReason, parseTranscript, researchEvidence, systemErrors, toolAttempts } from "../AgyJail";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Shapes captured from real agy 2026-09-23 transcripts (content trimmed).
const clean = [
  `{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"<USER_REQUEST>\\nReply with exactly: PONG\\n</USER_REQUEST>"}`,
  `{"step_index":1,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"PONG"}`,
].join("\n");

const deniedTool = [
  `{"step_index":0,"type":"USER_INPUT","status":"DONE","content":"run ls"}`,
  `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{"CommandLine":"\\"ls\\""}}]}`,
  `{"step_index":2,"type":"GENERIC","status":"ERROR","content":"permission check failed ... user denied"}`,
].join("\n");

const executedTools = [
  `{"step_index":0,"type":"USER_INPUT","status":"DONE","content":"x"}`,
  `{"step_index":1,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"run_command","args":{}}]}`,
  `{"step_index":2,"type":"GENERIC","status":"DONE","content":"The command exited with code 1."}`,
  `{"step_index":3,"type":"PLANNER_RESPONSE","status":"DONE","tool_calls":[{"name":"write_to_file","args":{}}]}`,
  `{"step_index":4,"type":"GENERIC","status":"DONE","content":"Created file"}`,
  `{"step_index":5,"type":"PLANNER_RESPONSE","status":"DONE","content":"The command output was: ..."}`,
].join("\n");

describe("AgyJail tripwire", () => {
  test("clean text-only turn has no tool attempts and yields the answer", () => {
    const s = parseTranscript(clean);
    expect(toolAttempts(s)).toEqual([]);
    expect(finalText(s)).toBe("PONG");
  });

  test("denied tool is still a violation (headless agy exits 0 on denial)", () => {
    const s = parseTranscript(deniedTool);
    expect(toolAttempts(s)).toEqual(["run_command", "step:GENERIC:ERROR"]);
    expect(finalText(s)).toBe("");
  });

  test("executed tools are all reported even when a final answer follows", () => {
    const s = parseTranscript(executedTools);
    expect(toolAttempts(s)).toEqual(["run_command", "step:GENERIC:DONE", "write_to_file", "step:GENERIC:DONE"]);
    expect(finalText(s)).toBe("The command output was: ...");
  });

  test("unknown step types count as attempts (fail closed on new agy step kinds)", () => {
    const s = parseTranscript(`{"step_index":0,"type":"BROWSER_ACTION","status":"DONE"}`);
    expect(toolAttempts(s)).toEqual(["step:BROWSER_ACTION:DONE"]);
  });

  test("agy SYSTEM error steps (429 quota) are harness errors, not tool attempts", () => {
    const s = parseTranscript([
      `{"step_index":0,"type":"USER_INPUT","status":"DONE","content":"x"}`,
      `{"step_index":1,"source":"SYSTEM","type":"ERROR_MESSAGE","status":"DONE","error":"API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached."}`,
    ].join("\n"));
    expect(toolAttempts(s)).toEqual([]);
    expect(systemErrors(s)[0]).toContain("429");
  });

  test("agy's own error is reported, not just its exit code", () => {
    const steps = parseTranscript(`{"step_index":0,"type":"USER_INPUT","status":"DONE","content":"x"}`);
    expect(noAnswerReason({ status: "ERROR", error: "Individual quota reached. Resets in 10h1m." }, 3, steps)).toBe("agy: Individual quota reached. Resets in 10h1m.");
    expect(noAnswerReason({ status: "ERROR" }, 3, steps)).toBe("no answer; status=ERROR exit=3");
  });

  test("an ERROR_MESSAGE claiming MODEL source still fails closed", () => {
    const s = parseTranscript(`{"step_index":0,"source":"MODEL","type":"ERROR_MESSAGE","status":"DONE"}`);
    expect(toolAttempts(s)).toEqual(["step:ERROR_MESSAGE:DONE"]);
  });
});

describe("AgyJail research evidence", () => {
  // Shape taken from a real jailed session (2026-09-26): planner search_web → GENERIC DONE result, then run_command.
  const steps = [
    { step_index: 0, type: "USER_INPUT", status: "DONE" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "search_web" }] },
    { step_index: 2, type: "GENERIC", status: "DONE", content: "transcript copy (may be truncated)" },
    { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
  ];

  test("search output comes from steps/N/output.txt, query parsed, non-search tools reported", () => {
    const dir = mkdtempSync(join(tmpdir(), "agy-ev-"));
    mkdirSync(join(dir, "2"));
    writeFileSync(join(dir, "2", "output.txt"), 'The search for "solar pro 4 price" returned the following summary:\n$0.09/$0.36 [openrouter.ai]');
    const { evidence, disallowed } = researchEvidence(steps, dir);
    expect(evidence).toHaveLength(1);
    expect(evidence[0].query).toBe("solar pro 4 price");
    expect(evidence[0].output).toContain("$0.09/$0.36");
    expect(evidence[0].path).toBe(join(dir, "2", "output.txt"));
    expect(disallowed).toEqual(["run_command"]);
  });

  test("parallel calls in one step each get their own result (finding 4d07a782)", () => {
    const par = [
      { step_index: 0, type: "USER_INPUT", status: "DONE" },
      { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "search_web" }, { name: "search_web" }] },
      { step_index: 2, type: "GENERIC", status: "DONE", content: 'The search for "a" returned A' },
      { step_index: 3, type: "GENERIC", status: "DONE", content: 'The search for "b" returned B' },
    ];
    const { evidence } = researchEvidence(par, mkdtempSync(join(tmpdir(), "agy-ev-")));
    expect(evidence.map((e) => [e.step, e.query])).toEqual([[2, "a"], [3, "b"]]);
  });

  test("falls back to transcript content when output.txt is missing", () => {
    const { evidence } = researchEvidence(steps, mkdtempSync(join(tmpdir(), "agy-ev-")));
    expect(evidence[0].output).toBe("transcript copy (may be truncated)");
    expect(evidence[0].path).toBeNull();
  });
});

describe("Gemini fallback", () => {
  const H = "gemini-4-hydrogen-medium";
  const res = (model: string, over: Partial<JailResult>): JailResult =>
    ({ ok: false, violation: false, text: "", model, session: null, tool_calls: [], steps: 0, in_tokens: 0, out_tokens: 0, duration_ms: 1, ...over });
  const fake = (first: Partial<JailResult>, second: Partial<JailResult> = { ok: true, text: "hi" }) => {
    const calls: string[] = [];
    const run = async (_p: string, o: { model?: string } = {}) => { calls.push(o.model!); return res(o.model!, calls.length === 1 ? first : second); };
    return { calls, run };
  };

  test("falls back once on quota, overload and removed models, and names the model that answered", async () => {
    for (const error of [
      "agy: Individual quota reached. Resets in 10h1m.",
      "agy: API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached.",
      "agy: This model is overloaded. Please try again later",
      'agy: invalid model selection (--model "gemini-3.8-flash-medium" --effort ""): model is not recognized',
    ]) {
      const f = fake({ error });
      const r = await runJailedWithFallback("p", { model: H }, f.run);
      expect(f.calls).toEqual([H, GEMINI_FALLBACK_MODEL]);
      expect(r.ok).toBe(true);
      expect(r.model).toBe(GEMINI_FALLBACK_MODEL);
    }
  });

  test("never retries a success, violation, timeout or bad answer", async () => {
    for (const first of [
      { ok: true, text: "429 quota" }, { violation: true, error: "agy: quota" }, { error: "timeout" },
      { error: "unparseable agy output; exit=1 stdout=429" }, { error: "agy answer contains a transcript truncation marker" },
    ]) {
      const f = fake(first);
      await runJailedWithFallback("p", { model: H }, f.run);
      expect(f.calls).toEqual([H]);
    }
  });

  test("both unavailable: reports both errors; the fallback model itself is not retried", async () => {
    const f = fake({ error: "agy: quota A" }, { error: "agy: quota B" });
    const r = await runJailedWithFallback("p", { model: H }, f.run);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("quota A");
    expect(r.error).toContain("quota B");
    const g = fake({ error: "agy: quota" });
    await runJailedWithFallback("p", { model: GEMINI_FALLBACK_MODEL }, g.run);
    expect(g.calls).toEqual([GEMINI_FALLBACK_MODEL]);
    expect(isModelUnavailable(res(H, { error: "timeout" }))).toBe(false);
  });

  test("fallback is a Gemini model", () => expect(GEMINI_FALLBACK_MODEL).toStartWith("gemini-"));
});
