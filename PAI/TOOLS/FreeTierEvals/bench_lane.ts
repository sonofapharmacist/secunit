#!/usr/bin/env bun
/**
 * bench_lane.ts — bench local models on your-inference-host through llama.cpp's router, then put prod back.
 *
 * Replaces the hand-written evict/serve/restore chain scripts. It stops prod and fast, starts a
 * llama-server router on :11437 with the presets in bench_lane.ini, and works through a plan: load
 * a stage's models, run its commands, unload, next stage. Prod is restored on any exit.
 *
 * Usage:
 *   bun bench_lane.ts plan.json --hours 3          # run
 *   bun bench_lane.ts plan.json --hours 3 --check  # validate only; touches nothing
 *
 * Plan: [{ "models": ["key"], "lanes": [["cmd", "cmd"], ["cmd"]] }]
 *   models  bench_lane.ini sections, all loaded together. They must fit in VRAM together.
 *   lanes   run side by side; commands inside a lane run in order, from this directory.
 * Commands get UBULLM_URL, LLAMACPP_BASE_URL and BENCH_PORT, which point at the router.
 *
 * What it is built around (router tests, 2026-12-18, ISA 20261218-151138):
 *   - Automatic loading is off. With it on, a request for a second model evicted the first before it
 *     had answered (HTTP 500). Here a model only loads when a stage asks for it.
 *   - The router has its own port, so a stray prod call fails instead of reaching a bench model.
 *   - :11437 is a night-lane port, so its root dead-man timer also restores prod after us if this
 *     process or host dies.
 *   - Not a prod server: swapping back to the 80B model takes about six minutes.
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join } from "path";
import { localInferenceOrigin } from "./local_host";

export interface Stage { models: string[]; lanes: string[][] }

const HERE = import.meta.dir;
const PAI = process.env.PAI_DIR ?? join(homedir(), ".claude", "PAI");
const INI = join(HERE, "bench_lane.ini");
const MAINT = join(PAI, "MEMORY", "STATE", "your-inference-host-maintenance.json");
const HOST = "your-inference-host";
const PORT = "11437";
const PROD_PORTS = ["11434", "11436"];
const ROUTER_BIN = "~/llama.cpp-v1.2.0/build/bin/llama-server";
/** Bench time must end by this local hour; the night lane takes the GPUs at 00:00. */
const LATEST_END_HOUR = 23;
const RESTORE_MIN = 20;

export const presetNames = (ini: string): string[] =>
  [...ini.matchAll(/^\[([^\]]+)\]/gm)].map((m) => m[1]).filter((n) => n !== "*");

/** Throws on a malformed plan, so a typo is caught before prod goes down. */
export function parsePlan(raw: string, presets: string[]): Stage[] {
  const plan = JSON.parse(raw) as Stage[];
  if (!Array.isArray(plan) || !plan.length) throw new Error("plan must be a non-empty array of stages");
  plan.forEach((s, i) => {
    if (!Array.isArray(s.models) || !s.models.length) throw new Error(`stage ${i + 1}: no models`);
    for (const m of s.models) if (!presets.includes(m)) throw new Error(`stage ${i + 1}: "${m}" is not a section in bench_lane.ini`);
    if (!Array.isArray(s.lanes) || !s.lanes.length || s.lanes.some((l) => !Array.isArray(l) || !l.length || l.some((c) => typeof c !== "string" || !c.trim())))
      throw new Error(`stage ${i + 1}: every lane needs at least one command`);
  });
  return plan;
}

/** Null when a run of `hours` from `now` ends in time, otherwise why not. */
export function windowProblem(now: Date, hours: number): string | null {
  if (!(hours > 0)) return "--hours must be a positive number";
  const latest = new Date(now);
  latest.setHours(LATEST_END_HOUR, 0, 0, 0);
  if (now.getHours() < 5) return "the night lane owns your-inference-host from 00:00 to 04:00, plus time to restore";
  return now.getTime() + hours * 3_600_000 > latest.getTime() ? `would run past ${LATEST_END_HOUR}:00; the night lane starts at 00:00` : null;
}

const log = (m: string) => console.log(`[bench-lane ${new Date().toLocaleTimeString("en-GB")}] ${m}`);

async function ssh(cmd: string, timeoutMs = 60_000): Promise<{ ok: boolean; out: string }> {
  const p = Bun.spawn(["ssh", "-o", "ConnectTimeout=10", HOST, cmd], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { ok: code === 0, out: (out + err).trim() };
}

async function alias(port: string): Promise<string | null> {
  try {
    const r = await fetch(`${localInferenceOrigin(port)}/v1/models`, { signal: AbortSignal.timeout(5000) });
    return r.ok ? ((await r.json()) as { data: { id: string }[] }).data[0]?.id ?? null : null;
  } catch { return null; }
}

async function until(check: () => Promise<boolean>, timeoutMs: number, everyMs = 3000): Promise<boolean> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(everyMs)) if (await check()) return true;
  return false;
}

const router = () => localInferenceOrigin(PORT);
async function post(path: string, body: object, timeoutMs = 60_000) {
  const r = await fetch(router() + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path} HTTP ${r.status}: ${text.slice(0, 200)}`);
  return text;
}
type Status = { value: string; failed?: boolean; exit_code?: number };
async function status(model: string): Promise<Status> {
  const r = await fetch(`${router()}/models`, { signal: AbortSignal.timeout(10_000) });
  const j = (await r.json()) as { data: { id: string; status: Status }[] };
  return j.data.find((m) => m.id === model)?.status ?? { value: "unknown" };
}

async function load(model: string) {
  const t = Date.now();
  await post("/models/load", { model });
  let s: Status = { value: "loading" };
  const up = await until(async () => { s = await status(model); return s.value === "loaded" || !!s.failed; }, 15 * 60_000);
  if (!up || s.failed) throw new Error(`${model} did not load (${s.failed ? `exit ${s.exit_code}` : "15 min timeout"}); see ~/bench-lane.log on ${HOST}`);
  const reply = JSON.parse(await post("/v1/chat/completions", { model, max_tokens: 2000, messages: [{ role: "user", content: "Reply with the single word: ready" }] }, 180_000));
  if (reply.choices?.[0]?.finish_reason !== "stop") throw new Error(`${model} loaded but did not answer: ${JSON.stringify(reply).slice(0, 200)}`);
  log(`${model} ready in ${Math.round((Date.now() - t) / 1000)}s`);
}

const children = new Set<Bun.Subprocess>();
let stopping = false;

async function runStage(s: Stage): Promise<boolean> {
  let ok = true;
  try {
    for (const m of s.models) await load(m); // in order: parallel loads fight over the same disk
    log(`GPU MiB used: ${(await ssh("nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits")).out.replace(/\s+/g, " / ")}`);
    const env = { ...process.env, UBULLM_URL: `${router()}/v1`, LLAMACPP_BASE_URL: `${router()}/v1/chat/completions`, BENCH_PORT: PORT };
    await Promise.all(s.lanes.map(async (cmds) => {
      for (const c of cmds) {
        if (stopping) return;
        log(`run: ${c}`);
        const p = Bun.spawn(["setsid", "bash", "-c", c], { cwd: HERE, env, stdio: ["ignore", "inherit", "inherit"] });
        children.add(p);
        const code = await p.exited;
        children.delete(p);
        log(`exit ${code}: ${c}`);
        ok &&= code === 0;
      }
    }));
  } catch (e) {
    log(`stage failed: ${(e as Error).message}`);
    ok = false;
  }
  for (const m of s.models) await post("/models/unload?wait=1", { model: m }, 120_000).catch(() => {}); // never loaded is fine
  return ok;
}

const DEADMAN_OFF = "sudo -n systemctl stop nightlane-deadman.timer nightlane-deadman.service 2>/dev/null; sudo -n systemctl reset-failed nightlane-deadman.timer nightlane-deadman.service 2>/dev/null; true";
const KILL_ROUTER = `P='[l]lama-server .*--port ${PORT}( |$)'; pkill -f "$P"; for i in $(seq 20); do pgrep -f "$P" >/dev/null || break; sleep 1; done; pkill -9 -f "$P"; sleep 2; true`;

async function main(argv: string[]) {
  const at = argv.indexOf("--hours");
  const hours = Number(at >= 0 ? argv[at + 1] : NaN);
  const file = argv.find((a, i) => !a.startsWith("--") && i !== at + 1);
  if (!file) { console.error("usage: bun bench_lane.ts plan.json --hours N [--check]"); process.exit(2); }
  const plan = parsePlan(readFileSync(file, "utf-8"), presetNames(readFileSync(INI, "utf-8")));
  const late = windowProblem(new Date(), hours);
  if (late) throw new Error(late);
  const before = await Promise.all(PROD_PORTS.map(alias));
  if (before.includes(null)) throw new Error(`prod is not healthy before we start: ${before.join(", ")}`);
  if (existsSync(MAINT)) throw new Error(`${MAINT} exists: something else has your-inference-host down`);
  const pre = await ssh(`test -x ${ROUTER_BIN} && ! pgrep -f '[l]lama-server .*--port ${PORT}( |$)' && ! systemctl is-active -q nightlane-deadman.timer`);
  if (!pre.ok) throw new Error(`${HOST} not ready (router binary missing, :${PORT} in use, or the dead-man is armed): ${pre.out}`);
  log(`plan ok: ${plan.length} stage(s), prod=${before[0]} fast=${before[1]}`);
  if (argv.includes("--check")) return;

  const deadline = Date.now() + hours * 3_600_000;
  let restoring: Promise<boolean> | null = null;
  const restore = () => restoring ??= (async () => {
    stopping = true;
    for (const p of children) try { process.kill(-p.pid, "SIGTERM"); } catch { /* gone */ }
    log("restoring prod");
    await ssh(KILL_ROUTER);
    await ssh("sudo -n systemctl start llama-server; sudo -n systemctl start --no-block llama-server-fast");
    const ok = await until(async () => (await Promise.all(PROD_PORTS.map(alias))).every((a, i) => a === before[i]), RESTORE_MIN * 60_000, 5000);
    if (ok) {
      await ssh(DEADMAN_OFF);
      try { unlinkSync(MAINT); } catch { /* gone */ }
      log(`prod restored: ${before.join(", ")}`);
    } else {
      // Leave the dead-man armed: it retries the restore.
      log("PROD RESTORE FAILED");
      await fetch("http://localhost:31337/notify", { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ title: "Bench lane: prod restore FAILED", message: `Check ${HOST}. The dead-man timer retries at its deadline.`, severity: "P1", source: "bench-lane", id: "bench-lane-restore" }) }).catch((e) => log(`notify failed: ${e}`));
    }
    return ok;
  })();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => { log(sig); restore().finally(() => process.exit(1)); });
  const timer = setTimeout(() => { log("deadline reached"); restore().finally(() => process.exit(1)); }, hours * 3_600_000);

  let ok = true;
  try {
    mkdirSync(dirname(MAINT), { recursive: true });
    writeFileSync(MAINT, JSON.stringify({ until: new Date(deadline + (RESTORE_MIN + 25) * 60_000).toISOString(), reason: "bench lane" }) + "\n");
    const arm = await ssh(`sudo -n /usr/local/sbin/nightlane-deadman-arm ${Math.round(hours * 3600 + (RESTORE_MIN + 5) * 60)} ${PORT}`);
    if (!arm.ok) throw new Error(`dead-man not armed: ${arm.out}`);
    const scp = Bun.spawnSync(["scp", "-q", INI, `${HOST}:bench-lane.ini`], { stdio: ["ignore", "pipe", "pipe"] });
    if (scp.exitCode !== 0) throw new Error(`scp: ${scp.stderr}`);
    log("stopping prod and fast");
    const stop = await ssh("sudo -n systemctl stop llama-server llama-server-fast");
    if (!stop.ok) throw new Error(`stop: ${stop.out}`);
    const bind = new URL(router()).hostname;
    await ssh(`(setsid nohup ${ROUTER_BIN} --models-preset ~/bench-lane.ini --no-models-autoload --models-max 0 --host ${bind} --port ${PORT} > ~/bench-lane.log 2>&1 < /dev/null &); sleep 2`);
    if (!(await until(async () => (await status(plan[0].models[0]).catch(() => ({ value: "unknown" }))).value !== "unknown", 60_000))) throw new Error("router did not come up; see ~/bench-lane.log");
    for (const [i, s] of plan.entries()) {
      if (stopping) break;
      log(`stage ${i + 1}/${plan.length}: ${s.models.join(", ")}`);
      ok = (await runStage(s)) && ok;
    }
  } catch (e) {
    log(`aborting: ${(e as Error).message}`);
    ok = false;
  }
  clearTimeout(timer);
  const back = await restore();
  log(`done: benches ${ok ? "ok" : "had failures"}, prod ${back ? "restored" : "NOT restored"}`);
  process.exit(ok && back ? 0 : 1);
}

if (import.meta.main) await main(process.argv.slice(2)).catch((e) => { console.error(`bench-lane: ${e.message}`); process.exit(2); });
