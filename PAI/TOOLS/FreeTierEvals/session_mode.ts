#!/usr/bin/env bun
/**
 * session_mode.ts — swap your-inference-host's prod for a session model for a few hours, then put prod back.
 *
 * For interactive work from other harnesses (Qwen Code, opencode, Claude Code via /v1/messages,
 * Codex via /v1/responses). A thin wrapper over bench_lane.ts: the plan loads one preset and its
 * only lane sleeps, so bench_lane does the stop / load / restore, the root dead-man timer, and the
 * time-window checks (not 00:00–05:00, not past 23:00). Stopping the unit restores prod at once.
 *
 *   bun session_mode.ts start --hours 3 [--preset qwen4_dondon_session]
 *   bun session_mode.ts status
 *   bun session_mode.ts stop
 *
 * While it runs, prod (:11434) and fast (:11436) are down: PAI tools on the local path fall back
 * or fail. The session model is served by the router on :11437 under the preset's name.
 *
 * Harness settings (the 2026-12-19 lesson, ProdModelChangeProcedure.md): set the harness's context
 * window to the server's n_ctx (131072) and raise its output cap, or it silently truncates replies.
 */
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { localInferenceOrigin } from "./local_host";

const UNIT = "your-inference-host-session";
const PORT = "11437";
const RESTORE_MARGIN_MIN = 15; // bench_lane needs time to restore prod inside its own deadline
const HERE = import.meta.dir;

const sh = (cmd: string[]) => spawnSync(cmd[0], cmd.slice(1), { stdio: "pipe", encoding: "utf-8", cwd: HERE }); // bench_lane.ts is named relative to here
const arg = (name: string) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : undefined; };
const active = () => sh(["systemctl", "--user", "is-active", "--quiet", UNIT]).status === 0;

function presetNames(): string[] {
  return [...readFileSync(join(HERE, "bench_lane.ini"), "utf-8").matchAll(/^\[([\w.-]+)\]/gm)].map((m) => m[1]);
}

async function served(): Promise<string> {
  const r = await fetch(`${localInferenceOrigin(PORT)}/v1/models`, { signal: AbortSignal.timeout(5_000) }).catch(() => null);
  if (!r?.ok) return "router not answering yet";
  const j = (await r.json().catch(() => ({}))) as { data?: Array<{ id: string; status?: { value?: string } }> };
  const loaded = (j.data ?? []).filter((m) => m.status?.value !== "unloaded").map((m) => `${m.id} (${m.status?.value ?? "?"})`);
  return loaded.join(", ") || "nothing loaded yet";
}

const cmd = process.argv[2];
if (cmd === "start") {
  const hours = Number(arg("--hours"));
  const preset = arg("--preset") ?? "qwen4_dondon_session";
  if (!(hours > 0.5)) { console.error("--hours must be more than 0.5"); process.exit(2); }
  if (!presetNames().includes(preset)) { console.error(`no preset [${preset}] in bench_lane.ini`); process.exit(2); }
  if (active()) { console.error(`${UNIT} is already running; stop it first`); process.exit(2); }
  const dir = join(HERE, "sweep_results", "sessions", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const holdS = Math.round((hours * 60 - RESTORE_MARGIN_MIN) * 60);
  writeFileSync(join(dir, "plan.json"), JSON.stringify([{ models: [preset], lanes: [[`sleep ${holdS}`]] }]));
  const check = sh(["bun", "bench_lane.ts", join(dir, "plan.json"), "--hours", String(hours), "--check"]);
  if (check.status !== 0) { console.error((check.stderr || check.stdout).trim()); process.exit(1); }
  // bun is the unit's main process and the only one `stop` signals (KillMode=process): bench_lane
  // catches SIGTERM and restores prod, which takes 6-9 min, inside TimeoutStopSec. The default
  // (signal the whole cgroup, SIGKILL after 90 s) would kill it mid-restore.
  const run = sh(["systemd-run", "--user", "--unit", UNIT, "-E", "PATH", "-E", "HOME", "-E", "PAI_DIR",
    "-p", "KillMode=process", "-p", "TimeoutStopSec=15min",
    "-p", `StandardOutput=file:${dir}/lane.log`, "-p", `StandardError=file:${dir}/lane.log`,
    `--working-directory=${HERE}`, process.execPath, "bench_lane.ts", `${dir}/plan.json`, "--hours", String(hours)]);
  if (run.status !== 0) { console.error(run.stderr.trim()); process.exit(1); }
  console.log(`started ${UNIT}: prod down, [${preset}] loading (~2 min) for ${hours} h`);
  console.log(`endpoint: ${localInferenceOrigin(PORT)}/v1   model: ${preset}   context: 131072`);
  console.log(`log: ${dir}/lane.log   end early: bun session_mode.ts stop`);
} else if (cmd === "status") {
  console.log(active() ? `${UNIT} running; serving: ${await served()}` : `${UNIT} not running (prod has your-inference-host)`);
} else if (cmd === "stop") {
  if (!active()) { console.log(`${UNIT} not running`); process.exit(0); }
  // SIGTERM to bench_lane alone, without blocking: it restores prod and exits, which ends the unit.
  sh(["systemctl", "--user", "kill", "--kill-whom=main", "--signal=SIGTERM", UNIT]);
  console.log(`stopped ${UNIT}; bench_lane is restoring prod (~6-9 min)`);
} else {
  console.error("usage: bun session_mode.ts start --hours N [--preset NAME] | status | stop");
  process.exit(2);
}
