/**
 * Planner.ts — turns last night's review findings into night-lane tasks, before the lane runs.
 *
 * The lane only trusts tests the local model didn't write, so every task needs a spec, hidden
 * acceptance tests and proof that they fail today and pass on a fix. A Sonnet session (claude -p,
 * subscription, pinned model) drafts those into a staging dir; it can read anything but write only
 * there, and it has no shell. This file then proves each draft deterministically, in the same
 * network-less grading container the lane uses: the hidden tests must FAIL on the repo's HEAD and
 * PASS once the drafted reference.patch is applied. Only drafts that pass both are enqueued
 * (by "planner", priority 0, so hand-written tasks go first). The reference patch is kept
 * beside the task as a fallback for the owner if the local model fails; the model never sees it.
 *
 * Called by `NightLane.ts night` between the nightly review and the lane run.
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { runOffline, runSetup } from "../lib/agent-container";
import { isOpen, loadQueue, type Finding } from "../lib/review-queue";
import { gradeTypes, typeBaseline } from "./types";

export const MAX_TASKS = 6;
export const PLANNER_MODEL = "claude-sonnet-5-5"; // pinned: aliases move with CLI updates
const PLANNER_TIMEOUT_MS = 40 * 60_000;

export interface StagedTask {
  finding_id: string;
  also_fixes?: string[];   // other findings the same change fixes (overlapping edits belong in one task)
  name: string;
  repo: string;            // absolute path, one of the lane's repos
  paths?: string[];        // required for ~/.claude (snapshot cap)
  verify: string;          // runs the agent's own tests
  acceptance_cmd: string;  // runs ONLY the hidden tests in acceptance/
  setup?: string;
}

/** One line of planned.jsonl. A finding's last line wins: deferred = offer it again, anything else = retired. */
export interface PlannedRecord { finding_id: string; task_id: string | null; date: string; deferred?: boolean; why?: string; setup_failed?: boolean }

/** Nights a finding's dependency install may fail before the planner stops drafting it (ca136c47). It stays open in the review queue. */
export const MAX_SETUP_FAILURES = 3;
export function setupFailures(records: PlannedRecord[]): Map<string, number> {
  const n = new Map<string, number>();
  for (const r of records) if (r.setup_failed) n.set(r.finding_id, (n.get(r.finding_id) ?? 0) + 1);
  return n;
}

/** The planner's standing decision per finding. */
export function plannedState(records: PlannedRecord[]): Map<string, "retired" | "deferred"> {
  return new Map(records.map((r) => [r.finding_id, r.deferred ? "deferred" : "retired"]));
}

/**
 * Open findings in repos the lane may touch: new ones from the last `hours`, plus every deferred one
 * however old (it was suitable, the night was just full). Deferred first, so they can't be starved.
 */
export function pickFindings(queue: Finding[], repoByLabel: Record<string, string>, planned: Map<string, "retired" | "deferred">, now: number, hours = 26): Finding[] {
  const since = now - hours * 3_600_000;
  const open = queue.filter((f) => isOpen(f.status) && repoByLabel[f.repo] !== undefined);
  return [
    ...open.filter((f) => planned.get(f.id) === "deferred"),
    ...open.filter((f) => !planned.has(f.id) && Date.parse(f.last_seen) >= since),
  ];
}

/**
 * What to record for each finding the planner was shown. Only an explicit outcome retires one:
 * queued, its draft failed the proof, or skipped as unsuitable. Everything else (deferred by the
 * planner, over the cap, its dependency install failed, or never reached because the session died)
 * comes back the next night.
 */
export function dispositions(ids: string[], o: { queued: Map<string, string>; rejected: Map<string, string>; skipped: Map<string, string>; deferred: Map<string, string>; setupFailed: Map<string, string>; earlierSetupFailures: Map<string, number> }, date: string): PlannedRecord[] {
  return ids.map((id) => {
    const base = { finding_id: id, task_id: o.queued.get(id) ?? null, date };
    if (base.task_id) return base;
    if (o.setupFailed.has(id)) {
      const nights = (o.earlierSetupFailures.get(id) ?? 0) + 1, why = o.setupFailed.get(id)!;
      return nights >= MAX_SETUP_FAILURES
        ? { ...base, setup_failed: true, why: `gave up after ${nights} failed installs: ${why}` }
        : { ...base, setup_failed: true, deferred: true, why };
    }
    const retired = o.rejected.has(id) ? `draft rejected: ${o.rejected.get(id)}` : o.skipped.get(id);
    if (retired !== undefined && !o.deferred.has(id)) return { ...base, why: retired };
    return { ...base, deferred: true, why: o.deferred.get(id) ?? "not reached" };
  });
}

/** Read skipped/ or deferred/: files named <finding-id-prefix>.txt, matched to the one finding they name. */
function readReasons(dir: string, ids: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(dir)) return out;
  for (const n of readdirSync(dir).filter((n) => n.endsWith(".txt"))) {
    const prefix = n.slice(0, -4);
    const hits = prefix.length >= 8 ? ids.filter((id) => id.startsWith(prefix)) : [];
    if (hits.length === 1) out.set(hits[0]!, readFileSync(join(dir, n), "utf-8").trim().slice(0, 300));
  }
  return out;
}

/** Shape check for a staged task.json. `findingRepos`: each finding the planner was shown, with its repo path. Returns the problem, or null. */
export function stagedProblem(t: Partial<StagedTask>, allowedRepos: string[], findingRepos: Map<string, string>): string | null {
  for (const k of ["finding_id", "name", "repo", "verify", "acceptance_cmd"] as const) {
    if (typeof t[k] !== "string" || !t[k]!.trim()) return `missing ${k}`;
  }
  if (!findingRepos.has(t.finding_id!)) return `unknown finding ${t.finding_id}`;
  if (t.also_fixes !== undefined && (!Array.isArray(t.also_fixes) || t.also_fixes.some((id) => !findingRepos.has(id)))) return "also_fixes names an unknown finding";
  if (!allowedRepos.includes(resolve(t.repo!))) return `repo ${t.repo} not allowed`;
  // Accepting the task closes these as fixed, so they must be findings its patch could fix (finding eb24be4e).
  const foreign = [t.finding_id!, ...(t.also_fixes ?? [])].find((id) => resolve(findingRepos.get(id)!) !== resolve(t.repo!));
  if (foreign) return `finding ${foreign} is in another repo`;
  if (t.paths !== undefined && (!Array.isArray(t.paths) || t.paths.some((p) => typeof p !== "string" || p.startsWith("/") || p.includes("..")))) return "bad paths";
  // setup runs with network access: only the harness writes it (withDeps), never a draft (finding 2167255d).
  if (t.setup !== undefined) return "setup is harness-owned; drafts must omit it";
  return null;
}

const PROMPT = (findings: Finding[], repoByLabel: Record<string, string>, stage: string, examples: string[]) => `You are the night-lane planner. A local coding model (in a sandbox, no network) works through a queue of tasks overnight. Each task is graded by HIDDEN acceptance tests the model never sees. Your job: turn suitable code-review findings below into tasks, by writing files into ${stage}. You can read any file; you can write only under ${stage}. You have no shell, so you cannot run anything; the harness will check your work by running it.

## Which findings are suitable
Take a finding only if ALL hold:
- the defect is real (read the code at the cited file and line and confirm it);
- the correct behaviour is unambiguous, with no policy or design judgement for the owner;
- a \`bun test\` file can check the fix with no network, secrets, GPU, Docker, ssh, or real external binaries, by importing the code and stubbing \`globalThis.fetch\` or the filesystem with temp dirs;
- the fix touches one or two files.
Take at most ${MAX_TASKS}, the most severe first. Taking none is a fine answer.

Every task is patched against the same commit, so two tasks must never edit the same function. When findings overlap like that, make ONE task that fixes them together: put the main one in "finding_id" and the rest in "also_fixes", and cover each in the spec and the hidden tests. If that would be too big for one task, take one and defer the others.

Account for every finding you don't take, with a one-line reason in a file named after the first 8 characters of its id:
- ${stage}/deferred/<id-prefix>.txt if it IS suitable but doesn't fit tonight (over the limit, or overlaps a task you took). You will see it again tomorrow.
- ${stage}/skipped/<id-prefix>.txt if it is NOT suitable. This is permanent: it will never be offered again.

## What to write per task, in ${stage}/<slug>/
- \`task.json\`: {"finding_id": "<full id>", "also_fixes": ["<full id>", ...], "name": "<slug>", "repo": "<absolute repo path>", "paths": [...], "verify": "...", "acceptance_cmd": "..."}
  - "also_fixes" is optional: omit it unless the task fixes more than one finding. Every finding named must be in the task's repo.
  - repo is one of: ${[...new Set(Object.values(repoByLabel))].join(", ")}.
  - "paths" (repo-relative, the files and directories the task needs; list only paths that exist in the repo) is REQUIRED when repo is the ~/.claude one; omit it otherwise.
  - "verify" runs the test file the model will write itself, e.g. \`bun test ./src/x/foo.test.ts\`.
  - "acceptance_cmd" runs ONLY your hidden test file(s), e.g. \`bun test ./src/x/zz_accept_foo.test.ts\`.
  - omit "setup": the harness adds package.json/lockfiles above your paths and installs dependencies itself. Never list node_modules.
- \`prompt.md\`: the task spec for the local model. Say what is wrong and why (cite the finding), the exact behaviour wanted, any exact function signatures, error-message substrings, and output strings your hidden tests assert. Tell it which test file to write and the command to run. Be precise: the model is capable but literal. Spec only what the tests check, and test everything the spec demands.
- \`acceptance/<repo-relative path>/zz_accept_<slug>.test.ts\`: the hidden tests. They are copied over the repo root before grading, so mirror the repo's layout. Assert behaviour, not implementation details. They MUST fail on the current code and pass on a correct fix.
- \`reference.patch\`: a unified diff (git format, a/ and b/ prefixes, paths relative to the repo root) of a correct fix against the repo's current HEAD. The harness applies it to prove your tests are passable; the local model never sees it. Do not include the hidden tests in it.

Good examples of finished tasks (read their task.json, prompt.md and acceptance/ before writing): ${examples.join(", ")}.

## Findings
${findings.map((f) => `- id ${f.id} | repo ${repoByLabel[f.repo]} | ${f.severity} | ${f.file}:${f.line ?? "?"}\n  ${f.description}`).join("\n")}

Finish with a one-line summary: how many tasks you staged, and how many findings you deferred and skipped.`;

function sh(cmd: string[], opts: { cwd?: string; input?: string; timeoutMs?: number } = {}) {
  const r = Bun.spawnSync(cmd, { cwd: opts.cwd, stdin: opts.input ? Buffer.from(opts.input) : undefined, stdout: "pipe", stderr: "pipe", timeout: opts.timeoutMs ?? 300_000 });
  return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() || (r.exitCode === null ? "timed out" : "") };
}

/** Run the drafting session. Subscription billing: no API keys in its env, never --bare. */
function draft(prompt: string, stage: string, log: (m: string) => void): boolean {
  const env: Record<string, string | undefined> = { ...process.env, PAI_AUTOMATED_SESSION: "1" };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  const r = Bun.spawnSync(["claude", "-p", "--model", PLANNER_MODEL, "--setting-sources", "", "--strict-mcp-config",
    "--tools", "Read,Glob,Grep,Write", "--allowedTools", "Read", "Glob", "Grep", `Edit(/${stage}/**)`,
    "--permission-mode", "dontAsk", "--output-format", "text", prompt],
  { cwd: stage, env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: PLANNER_TIMEOUT_MS });
  writeFileSync(join(stage, "_session.txt"), `${r.stdout}\n--- stderr ---\n${r.stderr}`);
  log(`planner session exit ${r.exitCode}: ${r.stdout.toString().trim().split("\n").at(-1)?.slice(0, 200) ?? ""}`);
  return r.exitCode === 0;
}

/** Keep only paths that exist at HEAD: a draft listing a file the repo doesn't have (a lockfile it assumed) is fixable, not fatal. */
function existingPaths(repo: string, paths: string[] | undefined): string[] | undefined {
  if (!paths) return undefined;
  return paths.filter((p) => sh(["git", "-C", repo, "cat-file", "-e", `HEAD:${p.replace(/\/+$/, "")}`]).ok);
}

/**
 * Dependency plumbing is the harness's job, not the drafting model's (it can't run anything, so it
 * guesses: smoke 2026-10-15 listed a lockfile that didn't exist, then node_modules/ and no install).
 * For every directory from each listed path up to the repo root, add the package.json, bun.lock
 * and tsconfig.json (for the type gate) tracked at HEAD; then install wherever a package.json declares dependencies.
 */
export function withDeps(t: StagedTask, atHead: (p: string) => boolean, deps: (pkgJson: string) => boolean): StagedTask {
  const dirs = new Set<string>([""]);
  for (const p of t.paths ?? []) {
    const parts = p.replace(/\/+$/, "").split("/");
    for (let i = parts.length - 1; i > 0; i--) dirs.add(parts.slice(0, i).join("/"));
  }
  const extra: string[] = [], installs: string[] = [];
  for (const d of [...dirs].sort()) {
    const pkg = d ? `${d}/package.json` : "package.json";
    if (!atHead(pkg)) continue;
    for (const f of [pkg, d ? `${d}/bun.lock` : "bun.lock", d ? `${d}/bun.lockb` : "bun.lockb", d ? `${d}/tsconfig.json` : "tsconfig.json"]) if (atHead(f)) extra.push(f);
    if (deps(pkg)) installs.push(`(cd ./${d} && bun install --frozen-lockfile)`);
  }
  const paths = t.paths ? [...new Set([...t.paths.filter((p) => !/(^|\/)node_modules(\/|$)/.test(p)), ...extra])] : undefined;
  // Never t.setup: a draft-supplied command would run with network access (stagedProblem rejects it too).
  const setup = installs.length ? installs.join(" && ") : undefined;
  return { ...t, paths, setup };
}

function hasDeps(repo: string, pkg: string): boolean {
  try {
    const j = JSON.parse(sh(["git", "-C", repo, "show", `HEAD:${pkg}`]).out);
    return Object.keys(j.dependencies ?? {}).length + Object.keys(j.devDependencies ?? {}).length > 0;
  } catch { return false; }
}

/**
 * Prove a staged draft: hidden tests fail on HEAD and pass with reference.patch applied. Returns the problem, or
 * the type-gate result for the reference fix: informational, since a fix with type errors still proves the tests.
 */
async function prove(dir: string, t: StagedTask, scratch: string): Promise<{ problem: string; setupFailed?: boolean } | { types: string }> {
  const bad = (problem: string) => ({ problem });
  const ws = join(scratch, "ws");
  rmSync(scratch, { recursive: true, force: true });
  mkdirSync(ws, { recursive: true });
  const head = sh(["git", "-C", t.repo, "rev-parse", "HEAD"]).out.trim();
  const x = sh(["bash", "-c", `git -C "$0" archive "$1" -- "\${@:3}" | tar -x -C "$2"`, t.repo, head, ws, ...(t.paths ?? [])]);
  if (!x.ok) return bad(`snapshot: ${x.err.trim().slice(0, 200)}`);
  sh(["chmod", "-R", "a+rwX", ws]);
  if (t.setup) {
    const s = await runSetup(ws, t.setup, `nl-plan-setup-${process.pid}`);
    writeFileSync(join(dir, "_proof-setup.log"), s.stdout.slice(-20_000));
    // The harness wrote the setup command, so its failure says nothing about the draft.
    if (s.status !== 0) return { problem: s.timedOut ? "setup timed out" : `setup exited ${s.status}`, setupFailed: true };
  }
  const overlay = join(dir, "acceptance");
  if (!existsSync(overlay)) return bad("no acceptance/ dir");
  const base = await runOffline(ws, `${t.acceptance_cmd} 2>&1`, 5 * 60_000, { overlay });
  writeFileSync(join(dir, "_proof-base.log"), base.stdout.slice(-20_000));
  if (base.status === 0) return bad("hidden tests already pass on HEAD");
  const patch = join(dir, "reference.patch");
  if (!existsSync(patch)) return bad("no reference.patch");
  // After the base run, so the hidden tests are in both counts and can't look like new errors.
  const keep = join(scratch, "tsconfig");
  const types0 = await typeBaseline(ws, t.paths, keep, (p) => existsSync(join(ws, p)), `nl-plan-types-${process.pid}-0`);
  const ap = sh(["git", "apply", "-p1", patch], { cwd: ws });
  if (!ap.ok) {
    const ap2 = sh(["patch", "-p1", "--batch", "--forward", "-i", patch], { cwd: ws });
    if (!ap2.ok) return bad(`reference.patch does not apply: ${(ap.err || ap2.out).trim().slice(0, 200)}`);
  }
  const fixed = await runOffline(ws, `${t.acceptance_cmd} 2>&1`, 5 * 60_000, { overlay });
  writeFileSync(join(dir, "_proof-fixed.log"), fixed.stdout.slice(-20_000));
  if (fixed.status !== 0) return bad(`hidden tests fail with reference.patch: ${fixed.stdout.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  return { types: (await gradeTypes(ws, types0, keep, `nl-plan-types-${process.pid}-1`)).detail };
}

export interface PlannerReport { findings: number; enqueued: string[]; rejected: Array<{ draft: string; why: string }>; skipped: number; deferred: number; setupFailed: number; error?: string }

export async function plan(opts: {
  pai: string; repoByLabel: Record<string, string>; allowedRepos: string[]; date: string; cache: string;
  enqueue: (dir: string, t: StagedTask, referenceTypes: string) => string; log: (m: string) => void;
}): Promise<PlannerReport> {
  const { pai, repoByLabel, log } = opts;
  const report: PlannerReport = { findings: 0, enqueued: [], rejected: [], skipped: 0, deferred: 0, setupFailed: 0 };
  const plannedPath = join(pai, "MEMORY", "NIGHTLANE", "planned.jsonl");
  const past = existsSync(plannedPath) ? readFileSync(plannedPath, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as PlannedRecord) : [];
  const planned = plannedState(past);
  const findings = pickFindings(loadQueue(join(pai, "MEMORY", "STATE", "code-review-queue.jsonl")), repoByLabel, planned, Date.now());
  report.findings = findings.length;
  if (!findings.length) { log("planner: no new findings"); return report; }

  const stage = join(opts.cache, "planner", opts.date);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const queueDir = join(pai, "MEMORY", "NIGHTLANE", "queue");
  const examples = existsSync(queueDir) ? readdirSync(queueDir).filter((d) => existsSync(join(queueDir, d, "acceptance"))).sort().slice(-3).map((d) => join(queueDir, d)) : [];
  log(`planner: drafting from ${findings.length} finding(s)`);
  if (!draft(PROMPT(findings, repoByLabel, stage, examples), stage, log)) report.error = "planner session failed";

  const findingRepos = new Map(findings.map((f) => [f.id, repoByLabel[f.repo]!]));
  const queuedFor = new Map<string, string>(), rejectedFor = new Map<string, string>(), setupFailedFor = new Map<string, string>();
  const drafts = readdirSync(stage).filter((d) => existsSync(join(stage, d, "task.json"))).slice(0, MAX_TASKS);
  for (const d of drafts) {
    let t: StagedTask;
    try { t = JSON.parse(readFileSync(join(stage, d, "task.json"), "utf-8")); } catch { report.rejected.push({ draft: d, why: "task.json unparseable" }); continue; }
    let problem = stagedProblem(t, opts.allowedRepos, findingRepos) ?? (existsSync(join(stage, d, "prompt.md")) ? null : "no prompt.md");
    let referenceTypes = "";
    if (!problem) {
      const repo = resolve(t.repo);
      t = withDeps({ ...t, repo, paths: existingPaths(repo, t.paths) },
        (f) => sh(["git", "-C", repo, "cat-file", "-e", `HEAD:${f}`]).ok, (pkg) => hasDeps(repo, pkg));
      if (t.paths && !t.paths.length) problem = "none of the listed paths exist at HEAD";
      else {
        const proof = await prove(join(stage, d), t, join(opts.cache, "planner-scratch", d));
        if ("problem" in proof && proof.setupFailed) {
          for (const id of [t.finding_id, ...(t.also_fixes ?? [])]) setupFailedFor.set(id, `draft not proven: ${proof.problem}`);
          report.setupFailed++; log(`planner: ${d} held for a later night: ${proof.problem}`);
          continue;
        }
        if ("problem" in proof) problem = proof.problem;
        else referenceTypes = proof.types;
      }
    }
    if (problem) {
      // A finding from another repo was only named by mistake: it isn't judged by this draft.
      for (const id of [t.finding_id, ...(Array.isArray(t.also_fixes) ? t.also_fixes : [])]) {
        if (typeof t.repo !== "string" || findingRepos.get(id) === resolve(t.repo)) rejectedFor.set(id, problem);
      }
      report.rejected.push({ draft: d, why: problem }); log(`planner: rejected ${d}: ${problem}`);
      continue;
    }
    try {
      const id = opts.enqueue(join(stage, d), t, referenceTypes);
      report.enqueued.push(id);
      for (const fid of [t.finding_id, ...(t.also_fixes ?? [])]) queuedFor.set(fid, id);
      log(`planner: queued ${id} for finding ${t.finding_id.slice(0, 8)}`);
    } catch (e) {
      report.rejected.push({ draft: d, why: `enqueue: ${e instanceof Error ? e.message : e}` });
    }
  }
  rmSync(join(opts.cache, "planner-scratch"), { recursive: true, force: true });
  const all = [...findingRepos.keys()];
  const records = dispositions(all, { queued: queuedFor, rejected: rejectedFor, skipped: readReasons(join(stage, "skipped"), all), deferred: readReasons(join(stage, "deferred"), all), setupFailed: setupFailedFor, earlierSetupFailures: setupFailures(past) }, opts.date);
  mkdirSync(dirname(plannedPath), { recursive: true });
  for (const r of records) appendFileSync(plannedPath, JSON.stringify(r) + "\n");
  report.deferred = records.filter((r) => r.deferred).length;
  report.skipped = records.filter((r) => !r.deferred && !r.task_id && !rejectedFor.has(r.finding_id)).length;
  log(`planner: ${report.enqueued.length} queued, ${report.deferred} deferred to a later night, ${report.skipped} skipped for good`);
  return report;
}
