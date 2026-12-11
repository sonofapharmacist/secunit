#!/usr/bin/env bun
/**
 * NightLane.ts — overnight, test-gated coding on your-inference-host with Qwen3.8-27B.
 *
 * 00:00 Pulse runs `start`, which spawns a detached `night`: the nightly code review (prod still up),
 * then the planner (Planner.ts: a Sonnet session turns new findings into proven tasks), then `run`.
 * `run` evicts prod on your-inference-host, starts
 * one Qwen3.8 server per V100, drains the queue through Qwen Code containers (agent egress: the
 * model servers only), grades each task offline, restores prod and verifies it, and writes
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
 *   bun NightLane.ts list | status | pause | resume | cancel <id> | requeue <id>
 *   bun NightLane.ts report [date]                                     (results + patch paths)
 *   bun NightLane.ts start                                             (Pulse 00:00: spawns `night`)
 *   bun NightLane.ts night [--no-review] [--no-planner]                 (review → planner → run, in order)
 *   bun NightLane.ts plan                                              (planner only, no lane run)
 *   bun NightLane.ts run [--deadline <ISO>] [--deadman-after <min>] [--no-preflight]   (the night itself;
 *        refuses a deadline more than 4 h out)
 *   bun NightLane.ts restore                                           (manual: bring prod back now)
 *   bun NightLane.ts deploy                                            (copy inference-host/*.sh to your-inference-host)
 */

import { appendFileSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { homedir } from "os";
import { docker, runAgent, runOffline, AGENT_IMAGE, CONTAINER_LIMITS, SETUP_ARGS } from "../lib/agent-container";
import { localInferenceOrigin } from "../FreeTierEvals/local_host";
import { plan, type PlannerReport, type StagedTask } from "./Planner";
import { afterRun, classify, GRADE_MARGIN_MIN, pickNext, slugify, windowEnd, type LaneReport, type Outcome, type Task } from "./lane";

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
  prod_ports: number[];
  review_repos: Record<string, string>; // nightly-review label -> repo path; the planner reads findings by label
}
const expand = (p: string) => resolve(p.replace(/^~(?=$|\/)/, HOME));
function config(): Config {
  return Bun.YAML.parse(readFileSync(join(PAI, "USER", "Config", "night-lane.yaml"), "utf-8")) as Config;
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

interface EnqueueOpts {
  name?: string; promptFile?: string; verify?: string; repo?: string; workspace?: string; paths?: string[];
  acceptance?: string; acceptanceCmd?: string; setup?: string; maxWall?: number; priority?: number; by?: string;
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
  saveTask({ ...t, status, attempts: resetAttempts ? 0 : t.attempts });
  console.log(`${id}: ${status}`);
}

function report(date = localDate()) {
  const p = join(STATE_DIR, `${date}.json`);
  if (!existsSync(p)) return console.log(`no night-lane report for ${date}`);
  const r = JSON.parse(readFileSync(p, "utf-8")) as LaneReport;
  if (r.planner) console.log(`planner: ${r.planner.enqueued.length} queued from ${r.planner.findings} finding(s), ${r.planner.rejected} rejected${r.planner.error ? `, ERROR ${r.planner.error}` : ""}${r.planner.enqueued.length ? `: ${r.planner.enqueued.join(", ")}` : ""}`);
  if (r.skipped) return console.log(`${date}: skipped (${r.skipped})`);
  console.log(`${date}: ${r.started} → ${r.ended}  restore: ${r.restore?.ok ? "ok" : `FAILED ${r.restore?.detail}`}`);
  for (const t of r.tasks) {
    const dir = join(RESULTS, date, t.id);
    console.log(`  ${t.outcome.padEnd(7)} ${t.id.padEnd(44)} ${Math.round(t.wall_s)}s${t.timed_out ? " (hit wall)" : ""}  +${t.patch_lines} lines`);
    console.log(`          ${dir}/patch.diff`);
  }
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
    enqueue: (dir: string, t: StagedTask) => enqueueTask(cfg, {
      name: t.name, promptFile: join(dir, "prompt.md"), verify: t.verify, repo: t.repo, paths: t.paths,
      acceptance: join(dir, "acceptance"), acceptanceCmd: t.acceptance_cmd, setup: t.setup, priority: 0, by: "planner",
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
      try { planner = await runPlanner(cfg); } catch (e) { planner = { findings: 0, enqueued: [], rejected: [], skipped: 0, error: String(e) }; log(`planner failed: ${e}`); }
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
  const scp = sh(["scp", "-q", "-o", "BatchMode=yes", join(HERE, "inference-host", "q38-serve.sh"), `${cfg.ssh_host}:night-lane/`]);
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

const FOOTER = (verify: string) => `

---
You are working in /work, a snapshot of the repository. Make the change described above, then make sure \`${verify}\` passes. Leave your changes in the working tree; do not commit. There is no network access apart from the model; dependencies are already installed.`;

/** Agent containers: model servers only (via the proxy), no caps, read-only root, bounded resources. */
const AGENT_ARGS = ["--network", NET, "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent/.cache", ...CONTAINER_LIMITS];

/** Set by the deadline or a signal: workers take no new tasks, and a task cut off mid-way scores as infra. */
let stopping = false;

async function runTask(cfg: Config, t: Task, port: number, date: string, deadline: number) {
  const work = join(CACHE, "work", date, t.id), ws = join(work, "ws"), gitDir = join(work, "git"), out = join(RESULTS, date, t.id);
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
    const name = `nl-setup-${t.id}`;
    const s = await docker(["run", "--rm", "--name", name, ...SETUP_ARGS, "-v", `${ws}:/work`, AGENT_IMAGE, "bash", "-lc", `${t.setup} 2>&1`], 10 * 60_000, name);
    writeFileSync(join(out, "setup.log"), s.stdout.slice(-20_000));
    const touched = git("diff", "--name-only", snapshot).out.trim();
    if (s.status !== 0) infra = `setup exited ${s.status}`;
    else if (touched) infra = `setup modified tracked files (${touched.split("\n").slice(0, 3).join(", ")}); use a frozen/no-write install`;
    // Anything else setup wrote (a generated lockfile, build output) goes into the base, not the patch.
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "night-lane setup");
  }
  const base = git("rev-parse", "HEAD").out.trim();

  // 3. Agent. Its wall clock leaves room for grading before the deadline.
  const maxWall = Math.min(t.max_wall_min, Math.floor((deadline - Date.now()) / 60_000) - GRADE_MARGIN_MIN);
  if (!infra && maxWall < 5) infra = "no time left in the window";
  const run = infra || stopping ? null : await runAgent({
    ws, qcfg: join(work, "qcfg"), name: `nl-agent-${t.id}`, prompt: t.prompt + FOOTER(t.verify),
    model: cfg.model_alias, baseUrl: `http://${PROXY}:${port}/v1`, maxWall: `${maxWall}m`,
    hardTimeoutMs: (maxWall + 3) * 60_000, dockerArgs: AGENT_ARGS,
  });
  if (run?.infra_error) infra = `model server: ${run.result_excerpt}`;

  // 4. Patch: everything in the workspace (tracked or new, ignored files excluded) vs the base.
  git("add", "-A");
  const patch = git("diff", "--cached", "--binary", base).out;
  writeFileSync(join(out, "patch.diff"), patch);
  const patch_lines = patch.split("\n").filter((l) => /^[+-](?![+-])/.test(l)).length;
  // A repo the agent created inside /work lands as a gitlink, not its files: flag it for review.
  const nested_repo = /^new file mode 160000/m.test(patch);

  // 5. Grade offline: the task's verify, then hidden acceptance tests (overlaid in-container).
  let verifyOk = false, acceptanceOk: boolean | null = null;
  if (!infra && run && !stopping) {
    const v = await runOffline(ws, `${t.verify} 2>&1`, 10 * 60_000, { name: `nl-grade-${t.id}-v` });
    writeFileSync(join(out, "verify.log"), v.stdout.slice(-20_000));
    verifyOk = v.status === 0;
    if (t.has_acceptance) {
      const a = await runOffline(ws, `${t.acceptance_cmd ?? t.verify} 2>&1`, 10 * 60_000, { name: `nl-grade-${t.id}-a`, overlay: join(QUEUE, t.id, "acceptance") });
      writeFileSync(join(out, "acceptance.log"), a.stdout.slice(-20_000));
      acceptanceOk = a.status === 0;
    }
  }
  if (!run && !infra) infra = "stopped before the agent ran";
  // Killed by the deadline or a signal mid-task: not the model's fault, don't burn an attempt.
  if (stopping && !infra && !(verifyOk && acceptanceOk !== false)) infra = "cut off by the deadline";

  const outcome: Outcome = classify({ infra: !!infra, timedOut: run?.timedOut ?? false, verifyOk, acceptanceOk });
  const wall_s = run?.wall_s ?? 0;
  if (run) writeFileSync(join(work, "transcript.json"), run.transcript); // transcripts stay in the cache, not in MEMORY
  writeFileSync(join(out, "result.json"), JSON.stringify({
    id: t.id, outcome, infra: infra || undefined, verify_ok: verifyOk, acceptance_ok: acceptanceOk,
    timed_out: run?.timedOut ?? false, wall_s: Math.round(wall_s), num_turns: run?.num_turns, tool_calls: run?.tool_calls,
    output_tokens: run?.output_tokens, result_excerpt: run?.result_excerpt, port, base_commit: t.base_commit,
    transcript: join(work, "transcript.json"), patch_lines, nested_repo,
  }, null, 2) + "\n");
  saveTask(afterRun(t, outcome, date, wall_s));
  log(`${t.id}: ${outcome} (${Math.round(wall_s)}s, +${patch_lines} lines${infra ? `, ${infra}` : ""})`);
  return { id: t.id, outcome, wall_s, timed_out: run?.timedOut ?? false, patch_lines };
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
  const plannerSummary = planner && { findings: planner.findings, enqueued: planner.enqueued, rejected: planner.rejected.length, error: planner.error };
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
      const r = ssh(cfg, `~/night-lane/q38-serve.sh ${s.gpu} ${s.port}`);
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
          report.tasks.push(await runTask(cfg, t, s.port, date, deadline));
        } catch (e) {
          log(`${t.id}: harness error ${e}`);
          saveTask(afterRun(t, "infra", date, 0));
          report.tasks.push({ id: t.id, outcome: "infra", wall_s: 0, timed_out: false, patch_lines: 0 });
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
