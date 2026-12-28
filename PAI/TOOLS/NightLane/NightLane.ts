#!/usr/bin/env bun
/**
 * NightLane.ts — overnight, test-gated coding on your-inference-host with a local model (night-lane.yaml serve_script).
 *
 * 00:00 Pulse runs `start`, which spawns a detached `night`: the nightly code review (prod still up),
 * then the planner (Planner.ts: a Sonnet session turns new findings into proven tasks), then `run`.
 * `run` evicts prod on your-inference-host, starts
 * one lane server per V100, drains the queue through Qwen Code containers (agent egress: the
 * model servers only), grades each task offline, retries a failure once with what went wrong, restores prod and verifies it, and writes
 * MEMORY/STATE/night-lane/<date>.json for the 07:02 digest. Patches are never applied here.
 *
 * Safety: a dead-man timer on your-inference-host (root, systemd-run) restores prod 15 min after the window even
 * if this process dies. While prod is down, MEMORY/STATE/your-inference-host-maintenance.json mutes llm-health.
 *
 * Design: MEMORY/WORK/20261014-night-lane/DESIGN.md · Config: USER/Config/night-lane.yaml
 *
 * Usage:
 *   bun NightLane.ts enqueue --repo <path> --name <slug> --prompt-file <md> --verify "<cmd>"
 *        [--acceptance <dir>] [--acceptance-cmd "<cmd>"] [--setup "<cmd>"] [--paths a,b]
 *        [--max-wall <min>] [--priority <n>] [--by <who>]
 *   bun NightLane.ts enqueue --workspace <dir> --name <slug> ...      (plain dir, e.g. eval tasks)
 *   bun NightLane.ts list | status | pause | resume | cancel <id> | requeue <id>   (requeue starts over: it
 *        drops the verdict and reopens the findings an accept closed)
 *   bun NightLane.ts report [date]                                     (results + patch paths)
 *   bun NightLane.ts accept <id> --commit <sha> [--edited | --reference]   (the patch was used: as is, after
 *        edits, or the planner's own fix instead; closes the task's review findings as fixed)
 *   bun NightLane.ts reject <id> --reason "<why>"                      (not used; its findings stay open, or reopen after an accept)
 *   bun NightLane.ts stats                                             (how much of the lane's work gets used)
 *   bun NightLane.ts start                                             (Pulse 00:00: spawns `night`)
 *   bun NightLane.ts night [--no-review] [--no-planner]                 (review → planner → run, in order)
 *   bun NightLane.ts plan                                              (planner only, no lane run)
 *   bun NightLane.ts run [--deadline <ISO>] [--deadman-after <min>] [--no-preflight]   (the night itself;
 *        refuses a deadline more than 4 h out)
 *   bun NightLane.ts restore                                           (manual: bring prod back now)
 *   bun NightLane.ts deploy                                            (copy inference-host/*.sh to your-inference-host)
 */

import { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { homedir } from "os";
import { docker, runAgent, runOffline, runSetup, serverContext, AGENT_IMAGE, CONTAINER_LIMITS } from "../lib/agent-container";
import { localInferenceOrigin } from "../FreeTierEvals/local_host";
import { plan, type PlannerReport, type StagedTask } from "./Planner";
import { afterRun, attemptDir, classify, GRADE_MARGIN_MIN, pickNext, recordRun, retryTonight, slugify, windowEnd, type LaneReport, type Outcome, type Task } from "./lane";
import { retryFeedback, retrySection } from "./retry";
import { gradeTypes, typeBaseline, typesFooter } from "./types";
import { belowBar, closable, laneStats, rate, undoAccept, verdictProblem, type Verdict } from "./verdict";
import { loadQueue, saveQueue, setStatus as setFindingStatus, type Finding } from "../lib/review-queue";

const HOME = homedir();
const PAI = process.env.PAI_DIR ?? join(HOME, ".claude", "PAI");
const HERE = import.meta.dir;
const LANE = join(PAI, "MEMORY", "NIGHTLANE");
const QUEUE = join(LANE, "queue");
const RESULTS = join(LANE, "results");
const PAUSED = join(LANE, "PAUSED");
const STATE_DIR = join(PAI, "MEMORY", "STATE", "night-lane");
const MAINT = join(PAI, "MEMORY", "STATE", "your-inference-host-maintenance.json");
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(HOME, ".cache"), "pai-nightlane");
const LOCK = join(CACHE, "run.lock");
const NIGHT_LOCK = join(CACHE, "night.lock");
const NET = "nightlane-int";
const PROXY = "nl-proxy";
const DEADMAN = "nightlane-deadman";
// Root-owned on your-inference-host; sudoers grants these (and the llama units) NOPASSWD, nothing else.
const RESTORE = "/usr/local/sbin/nightlane-restore";
const DEADMAN_ARM = "/usr/local/sbin/nightlane-deadman-arm";

interface Config {
  repos: string[]; window_end: string; deadman_after_end_min: number; ssh_host: string;
  servers: Array<{ gpu: number; port: number }>; model_alias: string; max_snapshot_mb: number;
  serve_script: string; // your-inference-host/<name>.sh that starts one lane server: "<script> GPU PORT"
  prod_ports: number[];
  review_repos: Record<string, string>; // nightly-review label -> repo path; the planner reads findings by label
}
const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, HOME));
function config(): Config {
  const cfg = Bun.YAML.parse(readFileSync(join(PAI, "USER", "Config", "night-lane.yaml"), "utf-8")) as Config;
  if (!/^[\w.-]+\.sh$/.test(String(cfg.serve_script ?? "")) || !existsSync(join(HERE, "inference-host", cfg.serve_script)))
    throw new Error(`night-lane.yaml serve_script must name a script in NightLane/your-inference-host/, got "${cfg.serve_script}"`);
  return cfg;
}

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const flag = (name: string) => argv.includes(`--${name}`);
const localDate = (t = Date.now()) => new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

function sh(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}) {
  const r = Bun.spawnSync(cmd, { cwd: opts.cwd, stdin: opts.input ? Buffer.from(opts.input) : undefined, stdout: "pipe", stderr: "pipe", timeout: opts.timeoutMs ?? 300_000 });
  return { ok: r.exitCode === 0, code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() || (r.exitCode === null ? "timed out" : "") };
}
/** spawnSync blocks the event loop, so every ssh is bounded: a dropped tailnet path must not freeze the run. */
function ssh(cfg: Config, remote: string, timeoutMs = 90_000) {
  return sh(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", cfg.ssh_host, remote], { timeoutMs });
}

// ---------------------------------------------------------------- queue

function loadTasks(): Task[] {
  if (!existsSync(QUEUE)) return [];
  return readdirSync(QUEUE).filter((d) => existsSync(join(QUEUE, d, "task.json")))
    .map((d) => JSON.parse(readFileSync(join(QUEUE, d, "task.json"), "utf-8")) as Task);
}
function saveTask(t: Task) {
  mkdirSync(join(QUEUE, t.id), { recursive: true });
  writeFileSync(join(QUEUE, t.id, "task.json"), JSON.stringify(t, null, 2) + "\n");
}

const referencePatch = (id: string) => join(QUEUE, id, "reference.patch");

interface EnqueueOpts {
  name?: string; promptFile?: string; verify?: string; repo?: string; workspace?: string; paths?: string[];
  acceptance?: string; acceptanceCmd?: string; setup?: string; maxWall?: number; priority?: number; by?: string;
  findingIds?: string[]; reference?: string; referenceTypes?: string;
}

function enqueue() {
  const id = enqueueTask(config(), {
    name: arg("name"), promptFile: arg("prompt-file"), verify: arg("verify"), repo: arg("repo"), workspace: arg("workspace"),
    paths: arg("paths")?.split(",").filter(Boolean), acceptance: arg("acceptance"), acceptanceCmd: arg("acceptance-cmd"),
    setup: arg("setup"), maxWall: arg("max-wall") ? Number(arg("max-wall")) : undefined,
    priority: arg("priority") ? Number(arg("priority")) : undefined, by: arg("by"),
  });
  const t = JSON.parse(readFileSync(join(QUEUE, id, "task.json"), "utf-8")) as Task;
  console.log(`queued ${id}${t.repo ? ` (${t.repo} @ ${t.base_commit!.slice(0, 8)})` : ""}`);
}

function enqueueTask(cfg: Config, o: EnqueueOpts): string {
  const { name, promptFile, verify } = o;
  const repoArg = o.repo, wsArg = o.workspace;
  if (!name || !promptFile || !verify) throw new Error("--name, --prompt-file and --verify are required (no verifier, no task)");
  if (!!repoArg === !!wsArg) throw new Error("exactly one of --repo or --workspace");
  const id = `${localDate().replace(/-/g, "")}-${slugify(name)}`;
  if (existsSync(join(QUEUE, id))) throw new Error(`task ${id} already exists`);

  const t: Task = {
    id, prompt: readFileSync(promptFile, "utf-8").trim(), verify,
    acceptance_cmd: o.acceptanceCmd, has_acceptance: !!o.acceptance, setup: o.setup,
    max_wall_min: o.maxWall ?? 25, priority: o.priority ?? 0,
    enqueued_by: o.by ?? "claude", enqueued_at: new Date().toISOString(), attempts: 0, status: "queued", history: [],
    finding_ids: o.findingIds, reference_types: o.referenceTypes,
  };
  mkdirSync(join(QUEUE, id), { recursive: true });
  try {
    if (repoArg) {
      const repo = expand(repoArg);
      if (!cfg.repos.map(expand).includes(repo)) throw new Error(`${repo} is not in night-lane.yaml repos`);
      const head = sh(["git", "-C", repo, "rev-parse", "HEAD"]);
      if (!head.ok) throw new Error(`${repo}: not a git repo`);
      t.repo = repo; t.base_commit = head.out.trim();
      const paths = o.paths;
      if (paths?.length) t.paths = paths;
      // The snapshot is committed state only: say so if the tree has uncommitted edits.
      const dirty = sh(["git", "-C", repo, "status", "--porcelain", "--", ...(paths ?? [])]).out.trim();
      if (dirty) console.warn(`warning: ${repo} has uncommitted changes; the task sees ${t.base_commit.slice(0, 8)} only`);
      const size = sh(["bash", "-c", `git -C "$0" archive "$1" -- "\${@:2}" | wc -c`, repo, t.base_commit, ...(paths ?? [])]);
      const mb = Number(size.out.trim()) / 1e6;
      if (mb > cfg.max_snapshot_mb) throw new Error(`snapshot is ${mb.toFixed(0)} MB (> ${cfg.max_snapshot_mb}); narrow it with --paths`);
    } else {
      cpSync(expand(wsArg!), join(QUEUE, id, "workspace"), { recursive: true });
      t.workspace = "workspace";
    }
    if (t.has_acceptance) cpSync(expand(o.acceptance!), join(QUEUE, id, "acceptance"), { recursive: true });
    // Beside acceptance/, never inside it: only acceptance/ is ever mounted in a container.
    if (o.reference) cpSync(o.reference, referencePatch(id));
    saveTask(t);
  } catch (e) {
    rmSync(join(QUEUE, id), { recursive: true, force: true });
    throw e;
  }
  return id;
}

function list() {
  const tasks = loadTasks().sort((a, b) => a.status.localeCompare(b.status) || b.priority - a.priority || a.enqueued_at.localeCompare(b.enqueued_at));
  if (!tasks.length) return console.log("queue empty");
  for (const t of tasks) {
    const last = t.history.at(-1);
    console.log(`${t.status.padEnd(9)} ${t.id.padEnd(44)} p${t.priority} try ${t.attempts}${last ? `  last: ${last.outcome} ${last.date}` : ""}`);
  }
}

function setStatus(id: string | undefined, status: Task["status"], resetAttempts = false) {
  if (!id || !existsSync(join(QUEUE, id, "task.json"))) throw new Error(`no task ${id}`);
  const t = JSON.parse(readFileSync(join(QUEUE, id, "task.json"), "utf-8")) as Task;
  // A requeue is a fresh start: no feedback, so the old patch isn't applied either.
  // It also loses its verdict, which was about the old patch.
  if (resetAttempts) { updateFindings(t, undefined); saveTask({ ...t, status, attempts: 0, feedback: undefined, verdict: undefined }); }
  else saveTask({ ...t, status });
  console.log(`${id}: ${status}`);
}

/** Findings a task fixes. Tasks queued before 2026-12-13 don't carry them; planned.jsonl does. */
function findingIds(t: Task): string[] {
  if (t.finding_ids) return t.finding_ids;
  const p = join(LANE, "planned.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { finding_id: string; task_id: string | null })
    .filter((r) => r.task_id === t.id).map((r) => r.finding_id);
}

/** Bring the review queue in line with a task's new verdict: reopen what its last accept closed, then close what this one fixed. */
function updateFindings(t: Task, v: Verdict | undefined) {
  const path = join(PAI, "MEMORY", "STATE", "code-review-queue.jsonl"), ids = findingIds(t), now = new Date().toISOString();
  const show = (f: Finding) => `    ${f.id.slice(0, 8)} ${f.severity} ${f.repo} ${f.file}:${f.line ?? "?"} ${f.description.slice(0, 100)}`;
  let { queue, reopened } = undoAccept(loadQueue(path), ids, t.verdict, now);
  let closed: Finding[] = [];
  if (v?.commit) {
    const repos = config().review_repos;
    const { close, elsewhere } = closable(queue, ids, (f) => !!t.repo && !!repos[f.repo] && expand(repos[f.repo]!) === t.repo);
    for (const f of close) queue = setFindingStatus(queue, f.id, "fixed", { by: "night-lane", commit: v.commit }, v.at);
    closed = close;
    if (elsewhere.length) console.log(`  left open, not in ${t.repo}:\n${elsewhere.map(show).join("\n")}`);
  }
  if (!reopened.length && !closed.length) return;
  saveQueue(path, queue);
  const back = reopened.filter((f) => !closed.some((c) => c.id === f.id));
  if (back.length) console.log(`  reopened:\n${back.map(show).join("\n")}`);
  if (closed.length) console.log(`  closed as fixed:\n${closed.map(show).join("\n")}`);
}

/** Record whether a patch was used. An accept also closes the task's open findings as fixed by that commit; a reject undoes that. */
function judge(id: string | undefined, v: Verdict) {
  const t = loadTasks().find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  const problem = verdictProblem(t, v);
  if (problem) throw new Error(problem);
  if (v.commit && t.repo) {
    const c = sh(["git", "-C", t.repo, "rev-parse", "--short", "--verify", `${v.commit}^{commit}`]);
    if (!c.ok) throw new Error(`${v.commit} is not a commit in ${t.repo}`);
    v.commit = c.out.trim();
  }
  saveTask({ ...t, verdict: v });
  console.log(`${t.id}: ${v.kind}${v.commit ? ` (${v.commit})` : ""}`);
  updateFindings(t, v);
}

function stats() {
  const tasks = loadTasks(), s = laneStats(tasks);
  console.log(`${rate(s)}: ${s.accepted} as written, ${s.edited} after edits`);
  console.log(`not used: ${s.rejected} rejected, ${s.reference} replaced by the planner's fix, ${s.parked} failed twice`);
  if (belowBar(s)) console.log("⚠ under the trial's 50% bar: time to stop or change the lane");
  const todo = tasks.filter((t) => t.repo && t.status === "done" && !t.verdict);
  if (todo.length) console.log(`no verdict yet:\n${todo.map((t) => `  ${t.id}`).join("\n")}`);
}

function report(date = localDate()) {
  const p = join(STATE_DIR, `${date}.json`);
  if (!existsSync(p)) return console.log(`no night-lane report for ${date}`);
  const r = JSON.parse(readFileSync(p, "utf-8")) as LaneReport;
  if (r.planner) console.log(`planner: ${r.planner.enqueued.length} queued from ${r.planner.findings} finding(s), ${r.planner.rejected} rejected${r.planner.deferred ? `, ${r.planner.deferred} held for a later night` : ""}${r.planner.error ? `, ERROR ${r.planner.error}` : ""}${r.planner.enqueued.length ? `: ${r.planner.enqueued.join(", ")}` : ""}`);
  if (r.skipped) return console.log(`${date}: skipped (${r.skipped})`);
  console.log(`${date}: ${r.started} → ${r.ended}  restore: ${r.restore?.ok ? "ok" : `FAILED ${r.restore?.detail}`}`);
  const byId = new Map(loadTasks().map((t) => [t.id, t]));
  for (const t of r.tasks) {
    const dir = join(RESULTS, date, t.dir ?? t.id), task = byId.get(t.id);
    console.log(`  ${t.outcome.padEnd(7)} ${t.id.padEnd(44)} ${Math.round(t.wall_s)}s${t.timed_out ? " (hit wall)" : ""}  +${t.patch_lines} lines${t.types ? `  types: ${t.types}` : ""}${t.attempt && t.attempt > 1 ? `  (attempt ${t.attempt})` : ""}`);
    console.log(`          ${dir}/patch.diff`);
    if (t.fallback) console.log(`          failed twice. The planner's own fix passes the hidden tests (types: ${task?.reference_types || "not checked"}):\n          ${referencePatch(t.id)}`);
    if (task?.verdict) console.log(`          verdict: ${task.verdict.kind}${task.verdict.reason ? ` (${task.verdict.reason})` : ""}`);
  }
  if (r.tasks.some((t) => { const k = byId.get(t.id); return k && !k.verdict && k.status !== "queued"; })) console.log("  After reviewing: accept <id> --commit <sha> [--edited | --reference], or reject <id> --reason \"...\"");
}

// ---------------------------------------------------------------- preflight

// No "prod busy" guard (dropped 2026-10-15, GP): live sessions' only local caller is the prompt
// classifier, whose cascade falls back to Haiku when prod is down; RulesInspector is cloud-first.

function preflight(cfg: Config): string | null {
  if (existsSync(PAUSED)) return "paused";
  const now = Date.now(), deadline = windowEnd(new Date(now), cfg.window_end);
  if (!pickNext(loadTasks(), new Set(), now, deadline)) return "empty queue";
  return null;
}

/** A lock whose pid is gone (crash, reboot) is stale: clear it instead of blocking every later night. */
function lockHeld(lock = LOCK): boolean {
  if (!existsSync(lock)) return false;
  const pid = Number(readFileSync(lock, "utf-8").trim());
  try { if (pid > 0) { process.kill(pid, 0); return true; } } catch { /* no such process */ }
  log(`clearing stale lock ${lock} (pid ${pid || "?"})`);
  try { unlinkSync(lock); } catch { /* gone */ }
  return false;
}

function writeReport(r: LaneReport) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(join(STATE_DIR, `${r.date}.json`), JSON.stringify(r, null, 2) + "\n");
}

/** Pulse entry point. Must return fast: Pulse runs cron jobs one after another. */
function start() {
  if (lockHeld(NIGHT_LOCK) || lockHeld()) { console.log("night already running"); return; }
  mkdirSync(join(CACHE, "logs"), { recursive: true });
  const logPath = join(CACHE, "logs", `${localDate()}.log`);
  const fd = openSync(logPath, "a");
  const p = Bun.spawn(["setsid", "bun", join(HERE, "NightLane.ts"), "night"], { stdout: fd, stderr: fd, stdin: "ignore", env: process.env });
  p.unref();
  console.log(`night started (pid ${p.pid}), log ${logPath}`);
}

/** The nightly review for every configured repo, while prod (KAT pre-filter) is still up. */
function review(cfg: Config) {
  for (const [label, repo] of Object.entries(cfg.review_repos)) {
    const r = sh(["bun", "run", join(PAI, "TOOLS", "NightlyCodeReview.ts"), "--repo", expand(repo), "--label", label], { timeoutMs: 30 * 60_000 });
    log(`review ${label}: exit ${r.code}${r.ok ? "" : ` ${r.err.trim().split("\n").at(-1)?.slice(0, 200)}`}`);
  }
}

async function runPlanner(cfg: Config): Promise<PlannerReport> {
  const repoByLabel = Object.fromEntries(Object.entries(cfg.review_repos).map(([k, v]) => [k, expand(v)]));
  return plan({
    pai: PAI, repoByLabel, allowedRepos: cfg.repos.map(expand), date: localDate(), cache: CACHE, log,
    enqueue: (dir: string, t: StagedTask, referenceTypes: string) => enqueueTask(cfg, {
      name: t.name, promptFile: join(dir, "prompt.md"), verify: t.verify, repo: t.repo, paths: t.paths,
      acceptance: join(dir, "acceptance"), acceptanceCmd: t.acceptance_cmd, setup: t.setup, priority: 0, by: "planner",
      findingIds: [t.finding_id, ...(t.also_fixes ?? [])], reference: join(dir, "reference.patch"), referenceTypes,
    }),
  });
}

/** review → planner → lane, strictly in order. Each step's failure is logged and the next still runs. */
async function night() {
  const cfg = config();
  mkdirSync(CACHE, { recursive: true });
  if (lockHeld(NIGHT_LOCK)) { log("night already running"); return; }
  writeFileSync(NIGHT_LOCK, String(process.pid));
  let planner: PlannerReport | undefined;
  try {
    if (!flag("no-review")) { log("step 1: nightly review"); try { review(cfg); } catch (e) { log(`review failed: ${e}`); } }
    if (!flag("no-planner") && !existsSync(PAUSED)) {
      log("step 2: planner");
      try { planner = await runPlanner(cfg); } catch (e) { planner = { findings: 0, enqueued: [], rejected: [], skipped: 0, deferred: 0, setupFailed: 0, error: String(e) }; log(`planner failed: ${e}`); }
    }
    log("step 3: lane");
    await runNight(planner);
  } finally {
    try { unlinkSync(NIGHT_LOCK); } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------- your-inference-host control

function deploy(cfg: Config) {
  const mk = ssh(cfg, "mkdir -p ~/night-lane");
  if (!mk.ok) throw new Error(`ssh ${cfg.ssh_host}: ${mk.err.trim()}`);
  // Every serve script ships, so switching serve_script back (rollback) needs no other step. The configured
  // one always does, whatever it is called (e9130e61).
  const serve = [...new Set([cfg.serve_script, "q38-serve.sh", "qwen4-serve.sh"])].map((f) => join(HERE, "inference-host", f));
  const scp = sh(["scp", "-q", "-o", "BatchMode=yes", ...serve, `${cfg.ssh_host}:night-lane/`]);
  if (!scp.ok) throw new Error(`scp: ${scp.err.trim()}`);
  ssh(cfg, "chmod +x ~/night-lane/*.sh");
  // restore.sh runs as root, so it is installed root-owned (by hand, with GP's sudo) where this lane can't
  // overwrite it. Flag when the repo copy has moved on, so an edit doesn't silently never ship.
  const installed = ssh(cfg, `sha256sum ${RESTORE}`).out.split(" ")[0];
  const local = sh(["sha256sum", join(HERE, "inference-host", "restore.sh")]).out.split(" ")[0];
  if (installed !== local) log(`WARNING ${RESTORE} differs from inference-host/restore.sh — reinstall: sudo install -o root -m 755 restore.sh ${RESTORE}`);
}

/** The lane servers' ports, as restore.sh arguments (validated numeric there too). */
function lanePorts(cfg: Config): string {
  return cfg.servers.map((s) => String(Math.trunc(s.port))).join(" ");
}

function armDeadman(cfg: Config, fireAt: number) {
  const secs = Math.max(60, Math.round((fireAt - Date.now()) / 1000));
  disarmDeadman(cfg);
  const r = ssh(cfg, `sudo -n ${DEADMAN_ARM} ${secs} ${lanePorts(cfg)}`);
  if (!r.ok) throw new Error(`dead-man not armed: ${r.err.trim()}`);
  log(`dead-man armed: restore in ${secs}s (${new Date(Date.now() + secs * 1000).toISOString()})`);
}
/** Stop and forget both transient units, so the next systemd-run --unit can reuse the name. */
function disarmDeadman(cfg: Config) {
  ssh(cfg, `sudo -n systemctl stop ${DEADMAN}.timer ${DEADMAN}.service 2>/dev/null; sudo -n systemctl reset-failed ${DEADMAN}.timer ${DEADMAN}.service 2>/dev/null; true`);
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, everyMs = 5000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check().catch(() => false)) return true;
    await Bun.sleep(everyMs);
  }
  return false;
}
async function servedAlias(port: number): Promise<string | null> {
  const r = await fetch(`${localInferenceOrigin(String(port))}/v1/models`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) return null;
  const j = (await r.json()) as { data?: Array<{ id: string }> };
  return j.data?.[0]?.id ?? null;
}

/**
 * Bring prod back and prove it. The gate is "every prod port serves a model again": the units
 * define which model, so the lane keeps no copy of the prod aliases to drift on a model swap.
 * RoutingDriftCheck then judges the aliases; a failure there is a warning in the report, not a
 * failed restore, so unrelated config drift doesn't page anyone at 04:00.
 */
async function restoreProd(cfg: Config): Promise<{ ok: boolean; detail: string }> {
  const prodUp = async () => {
    for (const p of cfg.prod_ports) if (!(await servedAlias(p))) return false;
    return true;
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = ssh(cfg, `sudo -n ${RESTORE} ${lanePorts(cfg)}`, 180_000);
    log(`restore attempt ${attempt}: ${r.ok ? r.out.trim() : r.err.trim()}`);
    if (!(await waitFor(prodUp, 10 * 60_000))) continue;
    const drift = sh(["bun", join(PAI, "TOOLS", "RoutingDriftCheck.ts"), "--quiet"]);
    const served = (await Promise.all(cfg.prod_ports.map(async (p) => `:${p} ${await servedAlias(p)}`))).join(", ");
    return { ok: true, detail: drift.ok ? `${served}; drift check clean` : `${served}; WARNING drift check: ${drift.out.trim().split("\n").slice(-2).join(" ")}` };
  }
  return { ok: false, detail: `${cfg.prod_ports.map((p) => ":" + p).join("/")} not serving after two restore attempts` };
}

async function notify(title: string, message: string) {
  try {
    await fetch("http://localhost:31337/notify", {
      method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ title, message, severity: "P1", source: "night-lane", id: `night-lane-${localDate()}` }),
    });
  } catch (e) { log(`notify failed: ${e}`); }
}

// ---------------------------------------------------------------- one task

const FOOTER = (verify: string, types: string) => `

---
You are working in /work, a snapshot of the repository. Make the change described above, then make sure \`${verify}\` passes.${types} Leave your changes in the working tree; do not commit. There is no network access apart from the model; dependencies are already installed.`;

/** Where the earlier patch sits in /work for the moment it takes to apply it. */
const PRIOR_DIR = ".nl-prior";

/**
 * Apply a patch inside the offline container, because it is the agent's own output. All or nothing: returns why
 * it failed, or null. `infra`: the container failed (timeout, docker's own 125-127), not the patch.
 */
async function applyPatch(ws: string, patch: string, mount: string, name: string): Promise<{ why: string; infra: boolean } | null> {
  mkdirSync(join(mount, PRIOR_DIR), { recursive: true });
  cpSync(patch, join(mount, PRIOR_DIR, "p.patch"));
  const a = await runOffline(ws, `git apply --whitespace=nowarn ${PRIOR_DIR}/p.patch 2>&1; s=$?; rm -rf ${PRIOR_DIR}; exit $s`, 60_000, { name, overlay: mount });
  rmSync(join(ws, PRIOR_DIR), { recursive: true, force: true }); // if the container was killed before its own cleanup
  if (a.status === 0) return null;
  return {
    why: a.stdout.trim().slice(0, 200) || (a.timedOut ? "timed out" : `exit ${a.status}`),
    infra: a.timedOut || a.status === null || (a.status >= 125 && a.status <= 127) || a.status === 137,
  };
}

/** Agent containers: model servers only (via the proxy), no caps, read-only root, bounded resources. */
const AGENT_ARGS = ["--network", NET, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent/.cache", ...CONTAINER_LIMITS];

/** Set by the deadline or a signal: workers take no new tasks, and a task cut off mid-way scores as infra. */
let stopping = false;

async function runTask(cfg: Config, t: Task, port: number, date: string, deadline: number) {
  const work = join(CACHE, "work", date, t.id), ws = join(work, "ws"), gitDir = join(work, "git"), clean = join(work, "clean"), accept = join(work, "accept");
  const dir = attemptDir(t.id, (n) => existsSync(join(RESULTS, date, n))), out = join(RESULTS, date, dir);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(out, { recursive: true });
  // The scratch repo's metadata lives OUTSIDE the mounted workspace: the agent can't touch its
  // config, so host-side git can't be made to run an fsmonitor, hook or filter it planted. A .git
  // the agent creates inside /work is just an ignored nested dir.
  const git = (...a: string[]) => sh(["git", `--git-dir=${gitDir}`, `--work-tree=${ws}`, "-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null",
    "-c", "user.name=night-lane", "-c", "user.email=night-lane@localhost", ...a]);
  let infra = "";

  // 1. Snapshot: committed state of the repo (or the queued workspace), as a fresh git repo.
  git("init", "-q");
  if (t.repo) {
    const x = sh(["bash", "-c", `git -C "$0" archive "$1" -- "\${@:3}" | tar -x -C "$2"`, t.repo, t.base_commit!, ws, ...(t.paths ?? [])]);
    if (!x.ok) infra = `snapshot: ${x.err.trim()}`;
    // Track exactly the real repo's tracked set, including tracked files its .gitignore matches,
    // so edits to them reach the patch.
    const tracked = sh(["git", "-C", t.repo, "ls-tree", "-r", "-z", "--name-only", t.base_commit!, "--", ...(t.paths ?? [])]).out;
    sh(["git", "--literal-pathspecs", `--git-dir=${gitDir}`, `--work-tree=${ws}`, "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: tracked });
  } else {
    cpSync(join(QUEUE, t.id, t.workspace!), ws, { recursive: true });
    git("add", "-A");
  }
  git("commit", "-q", "--allow-empty", "-m", "night-lane base");
  const snapshot = git("rev-parse", "HEAD").out.trim();
  sh(["chmod", "-R", "a+rwX", ws]);

  // 2. Setup (network allowed, no agent). It may add untracked/ignored files (node_modules), but it
  //    must not modify tracked files, or the patch's hunks wouldn't apply to the real repo.
  if (!infra && t.setup) {
    const s = await runSetup(ws, t.setup, `nl-setup-${t.id}`);
    writeFileSync(join(out, "setup.log"), s.stdout.slice(-20_000));
    const touched = git("diff", "--name-only", snapshot).out.trim();
    if (s.status !== 0) infra = s.timedOut ? "setup timed out" : `setup exited ${s.status}`;
    else if (touched) infra = `setup modified tracked files (${touched.split("\n").slice(0, 3).join(", ")}); use a frozen/no-write install`;
    // Anything else setup wrote (a generated lockfile, build output) goes into the base, not the patch.
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "night-lane setup");
  }
  const base = git("rev-parse", "HEAD").out.trim();

  // Type errors the project already has, so grading can tell them from new ones.
  const tsKeep = join(work, "tsconfig");
  const types0 = infra || stopping ? "not run" : await typeBaseline(ws, t.paths, tsKeep, (p) => existsSync(join(ws, p)), `nl-grade-${t.id}-t0`);

  // Grading happens in this copy, made before the agent starts, with only the patch added. What gets graded
  // is then exactly what gets reviewed: edits to node_modules or other ignored files, which a patch doesn't
  // show, can't help a task pass (finding 39354511).
  if (!infra && !stopping) {
    const c = sh(["cp", "-a", "--reflink=auto", ws, clean]);
    if (!c.ok) infra = `grading copy: ${c.err.trim().slice(0, 200)}`;
  }

  // A retry picks up from the failed attempt's patch; if it doesn't apply, the attempt starts from the original code.
  const prior = join(QUEUE, t.id, "prior.patch");
  let applied = false;
  if (!infra && !stopping && t.feedback && existsSync(prior) && statSync(prior).size > 0) {
    const why = await applyPatch(ws, prior, join(work, "prior"), `nl-grade-${t.id}-p`);
    applied = !why;
    log(`${t.id}: attempt ${t.attempts + 1}, earlier patch ${applied ? "applied" : `not applied: ${why!.why}`}`);
  }

  // 3. Agent. Its wall clock leaves room for grading before the deadline.
  const maxWall = Math.min(t.max_wall_min, Math.floor((deadline - Date.now()) / 60_000) - GRADE_MARGIN_MIN);
  if (!infra && maxWall < 5) infra = "no time left in the window";
  // Qwen Code is sized to the server's real window (agent-container qwenSettings); never guess it.
  let nCtx = 0;
  if (!infra && !stopping) {
    try { nCtx = await serverContext(localInferenceOrigin(String(port)), cfg.model_alias); }
    catch (e) { infra = `model server: ${(e as Error).message}`; }
  }
  const run = infra || stopping ? null : await runAgent({
    ws, qcfg: join(work, "qcfg"), name: `nl-agent-${t.id}`, prompt: t.prompt + (t.feedback ? retrySection(t.feedback, applied) : "") + FOOTER(t.verify, typesFooter(types0)),
    model: cfg.model_alias, baseUrl: `http://${PROXY}:${port}/v1`, maxWall: `${maxWall}m`, nCtx,
    hardTimeoutMs: (maxWall + 3) * 60_000, dockerArgs: AGENT_ARGS,
  });
  if (run?.infra_error) infra = `model server: ${run.result_excerpt}`;

  // 4. Patch: everything in the workspace (tracked or new, ignored files excluded) vs the base.
  git("add", "-A");
  const patchFile = join(out, "patch.diff");
  git("diff", "--cached", "--binary", `--output=${patchFile}`, base); // straight to disk: a string would mangle non-UTF-8 text
  const patch = existsSync(patchFile) ? readFileSync(patchFile, "utf-8") : "";
  const patch_lines = patch.split("\n").filter((l) => /^[+-](?![+-])/.test(l)).length;
  // A repo the agent created inside /work lands as a gitlink, not its files: flag it for review.
  const nested_repo = /^new file mode 160000/m.test(patch);

  // 5. Grade the patch offline, in the clean copy: new type errors, the task's verify, then hidden acceptance
  //    tests (overlaid in-container). Types go first, before any of the agent's own code has run there.
  //    Acceptance gets its own patched copy, taken before verify: verify runs the agent's tests, which could
  //    rewrite node_modules, ignored files or sources there and so make acceptance pass (finding c995f3d9).
  //    An acceptance_cmd that needs build output must build it itself.
  let verifyOk = false, acceptanceOk: boolean | null = null, typesOk: boolean | null = null, types = "n/a: not run";
  let typeErrors: string[] = [], verifyLog = "", acceptanceLog = "";
  // The patch is the agent's output, so one that doesn't apply is its failure: it costs an attempt, or the
  // task would rerun every night without ever parking (5c2e1428).
  let unappliable = false;
  if (!infra && run && !stopping && patch) {
    const why = await applyPatch(clean, patchFile, join(work, "patch"), `nl-grade-${t.id}-d`);
    if (why?.infra) infra = `grading: applying the patch: ${why.why}`;
    else if (why) {
      unappliable = true;
      verifyLog = `The patch made from your changes doesn't apply to a clean copy of the repo, so it was never tested. Don't edit .gitignore to expose files that setup created. git apply said: ${why.why}`;
      writeFileSync(join(out, "verify.log"), verifyLog);
    }
  }
  if (!infra && run && !stopping && !unappliable && t.has_acceptance) {
    const c = sh(["cp", "-a", "--reflink=auto", clean, accept]);
    if (!c.ok) infra = `acceptance copy: ${c.err.trim().slice(0, 200)}`;
  }
  if (!infra && run && !stopping && !unappliable) {
    const ty = await gradeTypes(clean, types0, tsKeep, `nl-grade-${t.id}-t`);
    ({ ok: typesOk, detail: types, fresh: typeErrors } = ty);
    if (ty.log) writeFileSync(join(out, "types.log"), ty.log.slice(-20_000));
    const v = await runOffline(clean, `${t.verify} 2>&1`, 10 * 60_000, { name: `nl-grade-${t.id}-v` });
    writeFileSync(join(out, "verify.log"), v.stdout.slice(-20_000));
    verifyOk = v.status === 0;
    verifyLog = v.timedOut ? `${v.stdout}\n(timed out)` : v.stdout;
    if (t.has_acceptance) {
      const a = await runOffline(accept, `${t.acceptance_cmd ?? t.verify} 2>&1`, 10 * 60_000, { name: `nl-grade-${t.id}-a`, overlay: join(QUEUE, t.id, "acceptance") });
      writeFileSync(join(out, "acceptance.log"), a.stdout.slice(-20_000));
      acceptanceOk = a.status === 0;
      acceptanceLog = a.stdout;
    }
  }
  for (const d of [clean, accept]) rmSync(d, { recursive: true, force: true }); // each can be half a gigabyte of node_modules
  if (!run && !infra) infra = "stopped before the agent ran";
  // Killed by the deadline or a signal mid-task: not the model's fault, don't burn an attempt.
  if (stopping && !infra && !(verifyOk && acceptanceOk !== false && typesOk !== false)) infra = "cut off by the deadline";

  const outcome: Outcome = classify({ infra: !!infra, timedOut: run?.timedOut ?? false, verifyOk, acceptanceOk, typesOk });
  const wall_s = run?.wall_s ?? 0;
  if (run) writeFileSync(join(work, "transcript.json"), run.transcript); // transcripts stay in the cache, not in MEMORY
  writeFileSync(join(out, "result.json"), JSON.stringify({
    id: t.id, outcome, infra: infra || undefined, verify_ok: verifyOk, acceptance_ok: acceptanceOk,
    types_ok: typesOk, types, type_errors: typeErrors.slice(0, 20),
    timed_out: run?.timedOut ?? false, wall_s: Math.round(wall_s), num_turns: run?.num_turns, tool_calls: run?.tool_calls,
    output_tokens: run?.output_tokens, result_excerpt: run?.result_excerpt, port, base_commit: t.base_commit,
    transcript: join(work, "transcript.json"), patch_lines, nested_repo,
  }, null, 2) + "\n");
  const failed = outcome === "red" || outcome === "timeout";
  const next = afterRun(t, outcome, date, wall_s, failed ? retryFeedback({ timedOut: run?.timedOut ?? false, verifyOk, verifyLog, typeErrors, acceptanceOk, acceptanceLog }) : undefined);
  if (failed) cpSync(patchFile, prior);
  saveTask(next);
  log(`${t.id}: ${outcome} (${Math.round(wall_s)}s, +${patch_lines} lines, types ${types}${infra ? `, ${infra}` : ""})`);
  return { next, row: { id: t.id, outcome, wall_s, timed_out: run?.timedOut ?? false, patch_lines, types, attempt: t.attempts + 1, dir, fallback: (next.status === "parked" && existsSync(referencePatch(t.id))) || undefined } };
}

// ---------------------------------------------------------------- the night

async function startProxy(cfg: Config) {
  await docker(["rm", "-f", PROXY], 30_000);
  await docker(["network", "rm", NET], 30_000);
  // isolated gateway: containers on this network can't reach the host either (sshd etc.).
  const n = await docker(["network", "create", "--internal", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated", NET], 30_000);
  if (n.status !== 0) throw new Error(`network: ${n.stderr.trim()}`);
  // Resolve on the host: the proxy container's DNS can't see tailnet names.
  const { address } = (await Bun.dns.lookup(new URL(localInferenceOrigin()).hostname, { family: 4 }))[0];
  const p = await docker(["run", "-d", "--rm", "--name", PROXY, ...CONTAINER_LIMITS, "-v", `${join(HERE, "proxy.ts")}:/opt/proxy.ts:ro`, AGENT_IMAGE,
    "bash", "-lc", `bun /opt/proxy.ts ${address} ${cfg.servers.map((s) => s.port).join(" ")}`], 60_000);
  if (p.status !== 0) throw new Error(`proxy: ${p.stderr.trim()}`);
  const c = await docker(["network", "connect", NET, PROXY], 30_000);
  if (c.status !== 0) throw new Error(`proxy connect: ${c.stderr.trim()}`);
}
async function stopContainers() {
  const ps = await docker(["ps", "-q", "--filter", "name=nl-agent-", "--filter", "name=nl-setup-", "--filter", "name=nl-grade-"], 30_000);
  const ids = ps.stdout.split("\n").filter(Boolean);
  if (ids.length) await docker(["kill", ...ids], 60_000);
  await docker(["rm", "-f", PROXY], 30_000);
  await docker(["network", "rm", NET], 30_000);
}

async function runNight(planner?: PlannerReport) {
  const cfg = config();
  const plannerSummary = planner && { findings: planner.findings, enqueued: planner.enqueued, rejected: planner.rejected.length, deferred: planner.deferred, setup_failed: planner.setupFailed || undefined, error: planner.error };
  const date = localDate();
  const now = Date.now();
  const deadline = arg("deadline") ? Date.parse(arg("deadline")!) : windowEnd(new Date(now), cfg.window_end);
  const deadmanAfterMin = Number(arg("deadman-after") ?? cfg.deadman_after_end_min);
  // A manual `run` at 05:00 would otherwise take prod until tomorrow's 04:00.
  if (!Number.isFinite(deadline) || deadline - now > 4 * 3_600_000 || deadline <= now) {
    log(`refusing: deadline ${arg("deadline") ?? cfg.window_end} is not within the next 4 hours (pass --deadline <ISO>)`);
    process.exitCode = 1;
    return;
  }
  if (!flag("no-preflight")) {
    const why = preflight(cfg);
    if (why) { writeReport({ date, skipped: why, tasks: [], planner: plannerSummary }); log(`skipped: ${why}`); return; }
  }
  mkdirSync(CACHE, { recursive: true });
  if (lockHeld()) { log(`lock held: ${readFileSync(LOCK, "utf-8")}`); return; }
  writeFileSync(LOCK, String(process.pid));

  const report: LaneReport = { date, started: new Date().toISOString(), tasks: [], planner: plannerSummary };
  let evicted = false, maintWritten = false, armed = false;
  // One restore, however many callers (finally, signals): each awaits the same promise.
  let restoring: Promise<void> | null = null;
  const restore = () => restoring ??= (async () => {
    stopping = true;
    await stopContainers();
    if (evicted) report.restore = await restoreProd(cfg);
    if (!evicted || report.restore?.ok) {
      if (armed) disarmDeadman(cfg);
      if (maintWritten) try { unlinkSync(MAINT); } catch { /* gone */ }
    } else {
      // Leave the dead-man and the maintenance file: the dead-man retries the restore.
      await notify("Night lane: prod restore FAILED", `${report.restore!.detail}. The dead-man timer on your-inference-host retries at its deadline; check ${cfg.ssh_host}.`);
    }
    report.ended = new Date().toISOString();
    const { used, judged, unreviewed } = laneStats(loadTasks());
    report.stats = { used, judged, unreviewed };
    writeReport(report);
    try { unlinkSync(LOCK); } catch { /* gone */ }
    log(`done: ${JSON.stringify(report.restore ?? "prod untouched")}`);
  })();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
    process.on(sig, () => { log(`${sig}: stopping and restoring`); stopping = true; restore().finally(() => process.exit(1)); });
  }

  let killer: ReturnType<typeof setTimeout> | undefined;
  try {
    deploy(cfg);
    // Safeguards before anything goes down.
    mkdirSync(dirname(MAINT), { recursive: true });
    writeFileSync(MAINT, JSON.stringify({ until: new Date(deadline + 45 * 60_000).toISOString(), reason: "night lane" }) + "\n");
    maintWritten = true;
    armDeadman(cfg, deadline + deadmanAfterMin * 60_000);
    armed = true;

    log("evicting prod");
    evicted = true;
    const stop = ssh(cfg, "sudo -n systemctl stop llama-server llama-server-fast");
    if (!stop.ok) throw new Error(`evict: ${stop.err.trim()}`);
    await Bun.sleep(5000);
    for (const s of cfg.servers) {
      const r = ssh(cfg, `~/night-lane/${cfg.serve_script} ${s.gpu} ${s.port}`);
      if (!r.ok) throw new Error(`launch gpu ${s.gpu}: ${r.err.trim()}`);
    }
    const up = await waitFor(async () => {
      for (const s of cfg.servers) if ((await servedAlias(s.port)) !== cfg.model_alias) return false;
      return true;
    }, 10 * 60_000);
    if (!up) throw new Error("lane servers not healthy within 10 min");
    log("lane servers up");
    await startProxy(cfg);

    // Hard stop at the deadline, whatever is running (agents, setup, grading).
    killer = setTimeout(() => { log("deadline: stopping"); stopping = true; stopContainers(); }, Math.max(0, deadline - Date.now()));
    const tasks = loadTasks(), taken = new Set<string>();
    await Promise.all(cfg.servers.map(async (s) => {
      while (!stopping) {
        const t = pickNext(tasks, taken, Date.now(), deadline);
        if (!t) return;
        taken.add(t.id);
        log(`:${s.port} → ${t.id}`);
        try {
          const { next, row } = await runTask(cfg, t, s.port, date, deadline);
          report.tasks = recordRun(report.tasks, row);
          if (retryTonight(next, row.outcome)) {
            tasks[tasks.indexOf(t)] = next;
            taken.delete(t.id);
            log(`${t.id}: will retry tonight if time allows`);
          }
        } catch (e) {
          log(`${t.id}: harness error ${e}`);
          saveTask(afterRun(t, "infra", date, 0));
          report.tasks = recordRun(report.tasks, { id: t.id, outcome: "infra", wall_s: 0, timed_out: false, patch_lines: 0 });
        }
      }
    }));
  } catch (e) {
    log(`aborting: ${e instanceof Error ? e.message : e}`);
    if (!report.tasks.length) report.skipped = `aborted: ${e instanceof Error ? e.message : e}`;
  } finally {
    clearTimeout(killer);
    await restore();
  }
}

async function manualRestore() {
  const cfg = config();
  deploy(cfg);
  await stopContainers();
  const r = await restoreProd(cfg);
  if (r.ok) { disarmDeadman(cfg); try { unlinkSync(MAINT); } catch { /* gone */ } }
  console.log(r.ok ? `ok: ${r.detail}` : `FAILED: ${r.detail}`);
  if (!r.ok) process.exit(1);
}

// ---------------------------------------------------------------- main

const cmd = argv[0];
try {
  switch (cmd) {
    case "enqueue": enqueue(); break;
    case "list": case "status": list(); if (existsSync(PAUSED)) console.log("(lane PAUSED)"); if (lockHeld(NIGHT_LOCK)) console.log(`(night running: pid ${readFileSync(NIGHT_LOCK, "utf-8")})`); if (lockHeld()) console.log(`(lane running: pid ${readFileSync(LOCK, "utf-8")})`); break;
    case "pause": mkdirSync(LANE, { recursive: true }); writeFileSync(PAUSED, new Date().toISOString() + "\n"); console.log("paused"); break;
    case "resume": try { unlinkSync(PAUSED); } catch { /* not paused */ } console.log("resumed"); break;
    case "cancel": setStatus(argv[1], "cancelled"); break;
    case "requeue": setStatus(argv[1], "queued", true); break;
    case "report": report(argv[1]); break;
    case "accept": {
      if (flag("edited") && flag("reference")) throw new Error("--edited or --reference, not both");
      judge(argv[1], { kind: flag("reference") ? "reference" : flag("edited") ? "edited" : "accepted", at: new Date().toISOString(), commit: arg("commit") });
      break;
    }
    case "reject": judge(argv[1], { kind: "rejected", at: new Date().toISOString(), reason: arg("reason") }); break;
    case "stats": stats(); break;
    case "start": start(); break;
    case "run": await runNight(); break;
    case "night": await night(); break;
    case "plan": console.log(JSON.stringify(await runPlanner(config()), null, 2)); break;
    case "restore": await manualRestore(); break;
    case "deploy": deploy(config()); console.log("deployed"); break;
    default: console.log(readFileSync(import.meta.path, "utf-8").split("*/")[0]); process.exit(cmd ? 1 : 0);
  }
} catch (e) {
  console.error(`night-lane: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
