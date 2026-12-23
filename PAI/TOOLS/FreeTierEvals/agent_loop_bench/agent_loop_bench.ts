#!/usr/bin/env bun
/**
 * Agent-loop bench — multi-turn agentic coding, graded by hidden tests.
 *
 * The unified bench is single-turn text in/out. This one runs Qwen Code (headless, --yolo) as the
 * agent harness against a local llama-server and lets the model read files, edit, run `bun test`
 * and iterate. That exercises what single-turn can't: tool-call formatting over many turns,
 * carrying reasoning across turns (preserve_thinking), and knowing when it's done.
 *
 * Safety: the agent's shell runs inside the pai-agent-loop Docker image with only a throwaway
 * copy of the task workspace mounted. Grading runs in a second container with --network none.
 *
 * Tasks: tasks/<name>/{task.json, workspace/, hidden/hidden.test.ts, reference/}. reference/ is
 * the overlay that proves the hidden tests are passable (see --validate).
 *
 * Usage:
 *   bun agent_loop_bench.ts --model qwen38_27b_b4096 [--port 11437] [--reps 2] [--tasks a,b] [--label x]
 *   bun agent_loop_bench.ts --validate            # base must fail, reference must score 100%
 *   bun agent_loop_bench.ts --summary [--run <run_id>,...]
 *
 * --concurrency N runs N agents at once against the one server (default 1) and tags each row, so
 * shared-server scores never mix with single-agent ones. --origin http://host:port overrides the
 * configured server. If the agent container needs a different address for it (Docker Desktop:
 * http://host.docker.internal:port), pass that as --agent-origin.
 *
 * --model is the llama-server alias (it's sent as the OpenAI model name); --port picks the server.
 */

import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, appendFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { localInferenceOrigin } from "../local_host";
import { runAgent, runOffline, serverContext, MIN_AGENT_CTX } from "../../lib/agent-container";

const ROOT = import.meta.dir;
const TASKS_DIR = join(ROOT, "tasks");
const RESULTS_DIR = join(ROOT, "results");
const RESULTS_JSONL = join(RESULTS_DIR, "agent_loop_results.jsonl");
interface Task { name: string; prompt: string; hidden_tests: number }

function arg(name: string, def?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

function loadTasks(filter?: string): Task[] {
  const want = filter ? new Set(filter.split(",")) : null;
  return readdirSync(TASKS_DIR)
    .filter((n) => !want || want.has(n))
    .sort()
    .map((name) => ({ name, ...JSON.parse(readFileSync(join(TASKS_DIR, name, "task.json"), "utf-8")) }));
}

/**
 * Copy hidden tests in and run them with no network. Returns passing test count. The copy
 * happens inside the container (runOffline overlay): host-side cpSync/chmod would follow any
 * symlink the agent planted under tests/ out of the workspace.
 */
async function grade(ws: string, task: Task): Promise<{ pass: number; ownSuitePass: boolean; out: string }> {
  // Unique per call: two reps of one task can be graded at the same moment under --concurrency.
  const overlay = mkdtempSync(join(tmpdir(), `alb-overlay-${task.name}-`));
  mkdirSync(join(overlay, "tests"), { recursive: true });
  cpSync(join(TASKS_DIR, task.name, "hidden", "hidden.test.ts"), join(overlay, "tests", "zz_hidden.test.ts"));
  spawnSync("chmod", ["-R", "a+rX", overlay]);
  const h = await runOffline(ws, "bun test tests/zz_hidden.test.ts 2>&1", 180_000, { overlay });
  rmSync(overlay, { recursive: true, force: true });
  const pass = Number(/^\s*(\d+) pass/m.exec(h.stdout)?.[1] ?? 0);
  // The agent's own suite, minus our hidden file: did it leave its own tests green?
  const own = await runOffline(ws, "rm -f tests/zz_hidden.test.ts; bun test 2>&1", 180_000);
  const ownSuitePass = own.status === 0 && /\d+ pass/.test(own.stdout);
  return { pass: Math.min(pass, task.hidden_tests), ownSuitePass, out: h.stdout.slice(-3000) };
}

function freshWorkspace(task: Task, dir: string, overlay?: string) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(join(TASKS_DIR, task.name, "workspace"), dir, { recursive: true });
  if (overlay) cpSync(overlay, dir, { recursive: true });
  spawnSync("chmod", ["-R", "a+rwX", dir]);
}

async function validate() {
  const base = join(tmpdir(), `alb-validate-${process.pid}`);
  let ok = true;
  for (const t of loadTasks(arg("tasks"))) {
    const b = join(base, `${t.name}-base`), r = join(base, `${t.name}-ref`);
    freshWorkspace(t, b);
    freshWorkspace(t, r, join(TASKS_DIR, t.name, "reference"));
    const gb = await grade(b, t), gr = await grade(r, t);
    const good = gb.pass < t.hidden_tests && gr.pass === t.hidden_tests;
    ok &&= good;
    console.log(`${good ? "ok  " : "BAD "} ${t.name.padEnd(20)} base ${gb.pass}/${t.hidden_tests}  reference ${gr.pass}/${t.hidden_tests}`);
  }
  rmSync(base, { recursive: true, force: true });
  process.exit(ok ? 0 : 1);
}

interface Row {
  run_id: string; ts: string; label: string; model: string; port: string; task: string; rep: number;
  score: number; hidden_pass: number; hidden_total: number; own_suite_pass: boolean;
  wall_s: number; exit: number | null; timed_out: boolean; infra_error: boolean; num_turns: number | null;
  tool_calls: number; input_tokens: number | null; output_tokens: number | null; result_excerpt: string;
  n_ctx: number; // server context the run actually had (rows before 2026-12-21 lack it)
  concurrency: number; // agents sharing the server (rows before 2026-12-22 lack it; all were 1)
}

async function runOne(task: Task, model: string, port: string, origin: string, runDir: string, rep: number, maxWall: string, nCtx: number): Promise<Omit<Row, "run_id" | "ts" | "label" | "concurrency">> {
  const caseDir = join(runDir, `${task.name}-r${rep}`);
  const ws = join(caseDir, "ws");
  freshWorkspace(task, ws);
  const r = await runAgent({ ws, qcfg: join(caseDir, "qcfg"), name: `alb-${process.pid}-${task.name}-r${rep}`,
    prompt: task.prompt, model, baseUrl: `${origin}/v1`, maxWall, nCtx });
  writeFileSync(join(caseDir, "transcript.json"), r.transcript);
  writeFileSync(join(caseDir, "stderr.txt"), r.stderr);
  const g = await grade(ws, task);
  writeFileSync(join(caseDir, "grade.txt"), g.out);
  return {
    model, port, task: task.name, rep,
    score: g.pass / task.hidden_tests, hidden_pass: g.pass, hidden_total: task.hidden_tests, own_suite_pass: g.ownSuitePass,
    wall_s: r.wall_s, exit: r.status, infra_error: r.infra_error, timed_out: r.timedOut, num_turns: r.num_turns,
    tool_calls: r.tool_calls, input_tokens: r.input_tokens, output_tokens: r.output_tokens, result_excerpt: r.result_excerpt,
    n_ctx: nCtx,
  };
}

function summary(runIds?: string[]) {
  const all = readFileSync(RESULTS_JSONL, "utf-8").trim().split("\n").map((l) => JSON.parse(l) as Row)
    .filter((r) => !runIds || runIds.includes(r.run_id));
  const infra = all.filter((r) => r.infra_error);
  if (infra.length) console.log(`(${infra.length} infra-error case(s) excluded: ${infra.map((r) => `${r.label}/${r.task}`).join(", ")})`);
  const rows = all.filter((r) => !r.infra_error);
  const byLabel = new Map<string, Row[]>();
  for (const r of rows) byLabel.set(r.label, [...(byLabel.get(r.label) ?? []), r]);
  console.log("label".padEnd(28), "cases", "mean%", "solved", "own-green", "med wall", "med turns");
  for (const [label, rs] of byLabel) {
    const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
    const mean = rs.reduce((s, r) => s + r.score, 0) / rs.length;
    console.log(label.padEnd(28), String(rs.length).padStart(5), (100 * mean).toFixed(0).padStart(5),
      `${rs.filter((r) => r.score === 1).length}/${rs.length}`.padStart(6),
      `${rs.filter((r) => r.own_suite_pass).length}/${rs.length}`.padStart(9),
      `${med(rs.map((r) => r.wall_s)).toFixed(0)}s`.padStart(8), String(med(rs.map((r) => r.num_turns ?? 0))).padStart(9));
    for (const t of [...new Set(rs.map((r) => r.task))].sort()) {
      const tr = rs.filter((r) => r.task === t);
      console.log("   ", t.padEnd(22), tr.map((r) => `${r.hidden_pass}/${r.hidden_total}${r.timed_out ? "T" : ""}`).join(" "),
        "  wall", tr.map((r) => r.wall_s.toFixed(0)).join("/"));
    }
  }
}

if (flag("validate")) await validate();
else if (flag("summary")) summary(arg("run")?.split(","));
else {
  const model = arg("model");
  if (!model) { console.error("--model <llama-server alias> required"); process.exit(1); }
  const port = arg("port", "11434")!;
  const reps = Number(arg("reps", "1"));
  const label = arg("label", model)!;
  const maxWall = arg("max-wall", "25m")!;
  const origin = arg("origin") ?? localInferenceOrigin(port);
  const agentOrigin = arg("agent-origin") ?? origin;
  const concurrency = Number(arg("concurrency", "1"));
  if (!Number.isInteger(concurrency) || concurrency < 1) { console.error("--concurrency must be a positive integer"); process.exit(1); }
  const run_id = `${new Date().toISOString().replace(/[-:]/g, "").slice(0, 15)}Z-${label}`;
  const runDir = join(RESULTS_DIR, run_id);
  mkdirSync(runDir, { recursive: true });
  const tasks = loadTasks(arg("tasks"));
  // Size Qwen Code to the server's real window, and refuse a window too small for agent work.
  const nCtx = await serverContext(origin, model);
  if (nCtx < MIN_AGENT_CTX && !flag("allow-small-ctx")) {
    console.error(`server context is ${nCtx}, below ${MIN_AGENT_CTX}: replies would be cut off mid tool call. Raise -c, or pass --allow-small-ctx to measure it anyway.`);
    process.exit(2);
  }
  console.log(`server n_ctx ${nCtx}`);
  console.log(`run ${run_id}: ${tasks.length} tasks × ${reps} reps, model ${model} on ${origin}, ${concurrency} agent(s) at once`);
  const jobs = Array.from({ length: reps }, (_, i) => tasks.map((t) => ({ t, rep: i + 1 }))).flat();
  // N workers pull from one queue, so N agents stay busy until the queue is empty.
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let job = jobs.shift(); job; job = jobs.shift()) {
      const { t, rep } = job;
      const ts = new Date().toISOString();
      const row: Row = { run_id, ts, label, ...(await runOne(t, model, port, agentOrigin, runDir, rep, maxWall, nCtx)), concurrency };
      appendFileSync(RESULTS_JSONL, JSON.stringify(row) + "\n");
      console.log(`  ${t.name.padEnd(22)} r${rep}  ${row.hidden_pass}/${row.hidden_total}  ${row.wall_s.toFixed(0)}s  turns ${row.num_turns}  tools ${row.tool_calls}${row.timed_out ? "  TIMEOUT" : ""}${row.infra_error ? "  INFRA" : ""}`);
    }
  }));
  summary([run_id]);
}
