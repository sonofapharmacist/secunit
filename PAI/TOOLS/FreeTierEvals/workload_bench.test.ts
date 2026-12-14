import { test, expect } from "bun:test";
import { aggregate, checkFloors, isOutage, compareTable, selectRuns, SCORERS, re, type ResultRow, combine } from "./workload_bench";

function row(case_id: string, rep: number, pass: boolean, model = "flash38", use_case = "uc"): ResultRow {
  return { run_id: "t", ts: "", model, use_case, case_id, rep, det_score: 1, rubric_score: 1, composite: pass ? 1 : 0,
    gates_ok: true, pass, scores: {}, cost_usd: 0, in_tokens: 0, out_tokens: 0, ms: 0 };
}

test("pass^k and pass@k on fixture: 3 all-pass, 4 partial, 3 all-fail", () => {
  const rows: ResultRow[] = [];
  for (let c = 0; c < 10; c++) for (let r = 1; r <= 5; r++) {
    const pass = c < 3 ? true : c < 7 ? r === 1 : false;
    rows.push(row(`c${c}`, r, pass));
  }
  const [a] = aggregate(rows);
  expect(a.pass_pow_k).toBeCloseTo(0.3);
  expect(a.pass_at_k).toBeCloseTo(0.7);
  expect(a.cases).toBe(10);
  expect(a.reps).toBe(5);
});

test("compare marks WIN/TIE/LOSE with 0.1 tie band", () => {
  const mk = (model: string, uc: string, p: number) => ({ model, use_case: uc, cases: 10, reps: 5, pass_at_k: p, pass_pow_k: p, mean_det: 0, mean_rubric: 0, mean_composite: 0, errors: 0, judge_errors: 0, cost_usd: 0 });
  const t = compareTable([mk("flash38", "a", 0.9), mk("haiku45", "a", 0.5), mk("flash38", "b", 0.6), mk("haiku45", "b", 0.65), mk("flash38", "c", 0.2), mk("haiku45", "c", 0.8)]);
  expect(t).toContain("| a | 0.900 | 0.500 | WIN |");
  expect(t).toContain("| b | 0.600 | 0.650 | TIE |");
  expect(t).toContain("| c | 0.200 | 0.800 | LOSE |");
});

test("inline (?i) flag translates", () => {
  expect(re("(?i)threats").test("## THREATS")).toBe(true);
});

test("knowledge_links: decoy link scores 0, honest orphan scores 1, missed genuine scores 0.5", () => {
  const e = { genuine: ["g1"], neutral: ["n1"], decoy: ["d1"] };
  const note = (rel: string) => `---\ntitle: x\nrelated:${rel}\n---\n# X\nbody`;
  expect(SCORERS.knowledge_links(note("\n  - slug: d1\n    type: related"), {}, e)).toBe(0);
  expect(SCORERS.knowledge_links(note("\n  - slug: g1\n    type: extends"), {}, e)).toBe(1);
  expect(SCORERS.knowledge_links(note(" []"), {}, e)).toBe(0.5);
  expect(SCORERS.knowledge_links(note(" []"), {}, { genuine: [], neutral: [], decoy: ["d1"] })).toBe(1);
  expect(SCORERS.knowledge_links(note("\n  - slug: invented\n    type: supports"), {}, e)).toBe(0);
});

test("isc_lines: strict format", () => {
  const good = "## Criteria\n\n- [ ] ISC-1: a\n- [ ] ISC-2: Anti: b\n- [ ] ISC-3: c\n- [ ] ISC-4: d\n- [ ] ISC-5: e";
  expect(SCORERS.isc_lines(good, { min: 5, max: 25 }, {})).toBe(1);
  expect(SCORERS.isc_lines(good.replace("ISC-3", "ISC-7"), { min: 5, max: 25 }, {})).toBe(0.8);
});

test("json_accept handles null tier", () => {
  const e = { accept: [{ mode: "NATIVE", tier: null }, { mode: "ALGORITHM", tier: 1 }] };
  expect(SCORERS.json_accept('{"mode":"NATIVE","tier":null}', {}, e)).toBe(1);
  expect(SCORERS.json_accept('```json\n{"mode":"ALGORITHM","tier":1}\n```', {}, e)).toBe(1);
  expect(SCORERS.json_accept('{"mode":"ALGORITHM","tier":3}', {}, e)).toBe(0);
});

test("judge failure never becomes a pass (no renormalizing to deterministic-only)", () => {
  const cfg: any = { pass_threshold: 0.7, criteria: { deterministic: [{ scorer: "x", weight: 0.4 }], rubric: { weight: 0.6, text: "" } } };
  expect(combine(cfg, { "0:x": 1 }, null, true).pass).toBe(false);   // judge expected, missing
  expect(combine(cfg, { "0:x": 1 }, null, false).pass).toBe(true);   // --no-judge smoke mode
  expect(combine(cfg, { "0:x": 1 }, 0.5, true).pass).toBe(true);     // 0.4 + 0.3 = 0.7
});

test("selectRuns: each (model, use_case) comes whole from the last listed run, never pooled", () => {
  const r = (run_id: string, model: string, use_case: string) => ({ run_id, model, use_case });
  const rows = [r("A", "flash", "x"), r("A", "flash", "x"), r("A", "flash", "y"), r("B", "flash", "x"), r("B", "haiku", "x"), r("C", "flash", "x")];
  const { rows: out, picked } = selectRuns(rows, ["A", "B"]);
  expect(out.filter((o) => o.model === "flash" && o.use_case === "x").map((o) => o.run_id)).toEqual(["B"]); // B overrides A, A's 2 reps dropped
  expect(picked.get("flash\ty")).toBe("A"); // only A has it
  expect(picked.get("haiku\tx")).toBe("B");
  expect(out.some((o) => o.run_id === "C")).toBe(false); // unlisted run excluded
});

test("floors: an outage is no result, never a regression; real failures still count", () => {
  const row = (i: number, over: Partial<ResultRow>) => ({ model: "m", use_case: "u", case_id: String(i), rep: 1, pass: false, ...over }) as ResultRow;
  const rows = (pass: number, fail: number, out: number) => [
    ...Array.from({ length: pass }, (_, i) => row(i, { pass: true })),
    ...Array.from({ length: fail }, (_, i) => row(100 + i, {})),
    ...Array.from({ length: out }, (_, i) => row(200 + i, { error: "agy: Individual quota reached. Resets in 10h1m." })),
  ];
  const v = (r: ResultRow[]) => checkFloors(r, { u: 10 }, { u: 0.6 })[0]!.verdict;
  expect(v(rows(3, 0, 7))).toBe("no result"); // 2026-12-13
  expect(v(rows(6, 1, 3))).toBe("ok");
  expect(v(rows(2, 5, 3))).toBe("below"); // can't reach 6 even if the rest passed
  expect(v(rows(5, 5, 0))).toBe("below");
  expect(v([])).toBe("no result"); // the circuit breaker skipped it
  expect(checkFloors([], { x: 10 }, { u: 0.6 })).toEqual([]);
});

test("isOutage: the model's own failures are not outages", () => {
  const e = (error?: string, judge_error?: string) => isOutage({ error, judge_error });
  expect(["no answer; status=ERROR exit=3", "HTTP 503: {}", "timeout"].map((x) => e(x))).toEqual([true, true, true]);
  expect(["empty content", "truncated (MAX_TOKENS at 3000)", "tool_use_violation [run_command] session=a-500-b", undefined].map((x) => e(x))).toEqual([false, false, false, false]);
  expect(e(undefined, "judge failed")).toBe(true);
});
