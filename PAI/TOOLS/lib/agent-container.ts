/**
 * agent-container.ts — run Qwen Code headless (--yolo) inside the pai-agent-loop Docker image.
 *
 * Shared by FreeTierEvals/agent_loop_bench (hidden-test grading) and NightLane (overnight
 * test-gated coding). The agent only ever sees a throwaway workspace mounted at /work and a
 * qwen config dir; nothing from ~/.claude is mounted. Image: FreeTierEvals/agent_loop_bench/Dockerfile.
 */

import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";

export const AGENT_IMAGE = "pai-agent-loop:0.25.1";

export const QWEN_SETTINGS = {
  privacy: { usageStatisticsEnabled: false },
  telemetry: { enabled: false },
  security: { auth: { selectedType: "openai" } },
  general: { checkpointing: { enabled: false } },
};

/**
 * Qwen Code settings for one run, sized to the server's real context. Without this, Qwen Code
 * caps every reply at 32,768 tokens and assumes a 262K window for any Qwen model. On 2026-12-19
 * a Qwen4 xhigh run thought for ~26K tokens, was cut off at 32,768 mid tool call, and resent the
 * identical request until the wall clock ran out: three tasks scored 0 for a client setting.
 * With contextWindowSize set, Qwen Code budgets each reply to the room left in the window.
 * It estimates its own system prompt and tools at ~30K tokens, so a 64K server leaves only ~33K.
 */
export function qwenSettings(nCtx: number) {
  return { ...QWEN_SETTINGS, model: { generationConfig: { contextWindowSize: nCtx, samplingParams: { max_tokens: nCtx } } } };
}

/** Below this, an agent's reply room is no better than Qwen Code's 32K default. */
export const MIN_AGENT_CTX = 65_536;

/**
 * The context size a llama-server (or router model) really runs with, from /props. Throws when it
 * can't be read: guessing is how the 2026-12-19 runs went wrong.
 */
export async function serverContext(origin: string, model: string): Promise<number> {
  for (const path of [`/props?model=${encodeURIComponent(model)}`, "/props"]) {
    const r = await fetch(`${origin}${path}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!r?.ok) continue;
    const j = (await r.json().catch(() => null)) as { default_generation_settings?: { n_ctx?: number }; n_ctx?: number } | null;
    const n = Number(j?.default_generation_settings?.n_ctx ?? j?.n_ctx);
    if (Number.isFinite(n) && n > 0) return n;
  }
  throw new Error(`can't read n_ctx for ${model} from ${origin}/props`);
}

/**
 * Per-container limits. your-pai-host is 4 CPUs / 7 GB and also runs Pulse; two agents plus grading
 * must not be able to starve it.
 */
export const CONTAINER_LIMITS = ["--memory", "2g", "--cpus", "1.5", "--pids-limit", "512"];

/**
 * Dependency-install containers (night-lane setup, planner proof). They need the registry, so they
 * keep the default network, but otherwise match grading: no capabilities, no privilege gain, a
 * read-only root. /work is the only writable mount; bun's cache goes to tmpfs because the bun
 * binary lives under ~/.bun. Finding 2167255d.
 */
export const SETUP_ARGS = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only",
  "--tmpfs", "/tmp", "--tmpfs", "/home/agent/.cache", "-e", "BUN_INSTALL_CACHE_DIR=/tmp/bun-cache", ...CONTAINER_LIMITS];

export interface DockerResult { status: number | null; stdout: string; stderr: string; timedOut: boolean }

/**
 * docker <args>, async so two workers can run side by side. On timeout the CLI is killed and
 * timedOut is set. Killing the CLI doesn't stop a running container (bash as PID 1 ignores the
 * proxied SIGTERM), so pass `killName` for any `docker run --name` and it gets `docker kill`ed too.
 */
export async function docker(args: string[], timeoutMs: number, killName?: string): Promise<DockerResult> {
  const p = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  let killed: Promise<unknown> = Promise.resolve();
  const timer = setTimeout(() => {
    timedOut = true;
    p.kill();
    if (killName) killed = Bun.spawn(["docker", "kill", killName], { stdout: "ignore", stderr: "ignore" }).exited;
  }, timeoutMs);
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const status = await p.exited;
  clearTimeout(timer);
  await killed; // don't hand back results while a killed container can still write to its mounts
  return { status: timedOut ? null : status, stdout, stderr, timedOut };
}

/**
 * Run a task's dependency install. A healthy one takes seconds, but two hung for ten minutes on
 * 2026-12-13, so it gets a short limit and a second try.
 */
export async function runSetup(ws: string, setup: string, name: string, timeoutMs = 3 * 60_000): Promise<DockerResult> {
  const once = () => docker(["run", "--rm", "--name", name, ...SETUP_ARGS, "-v", `${ws}:/work`, AGENT_IMAGE, "bash", "-lc", `${setup} 2>&1`], timeoutMs, name);
  const first = await once();
  if (first.status === 0) return first;
  const second = await once();
  return { ...second, stdout: `${first.stdout}\n--- ${first.timedOut ? "timed out" : `exited ${first.status}`}, second try ---\n${second.stdout}` };
}

export interface AgentRun {
  status: number | null; timedOut: boolean; wall_s: number; transcript: string; stderr: string;
  num_turns: number | null; input_tokens: number | null; output_tokens: number | null;
  tool_calls: number; result_excerpt: string; infra_error: boolean;
}

export interface AgentOpts {
  ws: string;            // host dir mounted at /work
  qcfg: string;          // host dir mounted at /home/agent/.qwen (settings + transcript)
  name: string;          // container name, so a timeout can kill it
  prompt: string;
  model: string;         // llama-server alias, sent as the OpenAI model name
  baseUrl: string;       // OpenAI base URL as seen from inside the container, ending in /v1
  maxWall: string;       // qwen --max-wall-time, e.g. "25m"
  nCtx: number;          // the server's real context size, from serverContext(); required so no caller forgets it
  dockerArgs?: string[]; // extra `docker run` flags (network, caps, read-only)
  hardTimeoutMs?: number;
}

/** Pull turn/token/tool counts out of Qwen Code's `-o json` event array. */
export function parseTranscript(raw: string, stderr = ""): Pick<AgentRun, "num_turns" | "input_tokens" | "output_tokens" | "tool_calls" | "result_excerpt" | "infra_error"> {
  let num_turns: number | null = null, input_tokens: number | null = null, output_tokens: number | null = null;
  let tool_calls = 0, result_excerpt = "", infra_error = false;
  try {
    for (const e of JSON.parse(raw) as any[]) {
      if (e.type === "assistant") for (const c of e.message?.content ?? []) if (c.type === "tool_use") tool_calls++;
      if (e.type === "result") {
        num_turns = e.num_turns ?? null;
        input_tokens = e.usage?.input_tokens ?? null;
        output_tokens = e.usage?.output_tokens ?? null;
        result_excerpt = String(e.result ?? e.error?.message ?? "").slice(0, 300);
        // The server never answered (crash, OOM restart, wrong port): not the model's fault.
        if (e.is_error && /API Error: Connection error|ConnectionRefused|ECONNRESET/.test(e.error?.message ?? "")) infra_error = true;
      }
    }
  } catch {
    result_excerpt = `unparseable transcript: ${stderr.slice(-200)}`;
  }
  return { num_turns, input_tokens, output_tokens, tool_calls, result_excerpt, infra_error };
}

export async function runAgent(o: AgentOpts): Promise<AgentRun> {
  mkdirSync(o.qcfg, { recursive: true });
  writeFileSync(join(o.qcfg, "settings.json"), JSON.stringify(qwenSettings(o.nCtx)));
  Bun.spawnSync(["chmod", "-R", "a+rwX", o.qcfg]);

  const t0 = Date.now();
  const r = await docker([
    "run", "--rm", "--name", o.name, ...(o.dockerArgs ?? []),
    "-v", `${o.ws}:/work`, "-v", `${o.qcfg}:/home/agent/.qwen`,
    "-e", "QWEN_CODE_SUPPRESS_YOLO_WARNING=1", "-e", `PROMPT=${o.prompt}`,
    "-e", `OPENAI_BASE_URL=${o.baseUrl}`, "-e", "OPENAI_API_KEY=local", "-e", `OPENAI_MODEL=${o.model}`,
    AGENT_IMAGE, "bash", "-lc",
    // Redirect to a file: piped stdout gets cut at 64KB when qwen exits before the pipe drains.
    `bun --bun ~/.bun/bin/qwen --yolo -o json --max-wall-time ${o.maxWall} --max-session-turns 80 "$PROMPT" > /home/agent/.qwen/transcript.json`,
  ], o.hardTimeoutMs ?? 45 * 60_000, o.name);
  // qcfg is agent-writable: only read the transcript if it's a plain file, never through a symlink.
  const tp = join(o.qcfg, "transcript.json");
  let transcript = r.stdout;
  try { if (lstatSync(tp).isFile()) transcript = readFileSync(tp, "utf-8"); } catch { /* none */ }
  return {
    status: r.status,
    timedOut: r.timedOut || r.status === 55, // 55 = qwen --max-wall-time
    wall_s: (Date.now() - t0) / 1000,
    transcript, stderr: r.stderr,
    ...parseTranscript(transcript, r.stderr),
  };
}

/**
 * Grading runs code the agent wrote, so it gets the agent's own containment: no capabilities,
 * no privilege escalation, read-only root with only /work and two tmpfs dirs writable.
 */
export const GRADE_CONTAINMENT = ["--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/home/agent/.cache"];

/**
 * Run a shell command over /work with no network. `overlay` (a host dir the agent never saw) is
 * mounted read-only and copied over /work inside the container first, so symlinks the agent
 * planted in /work resolve inside the container, never on the host. `restore` puts back what the overlay
 * replaced once the command ends (not if it is killed), so a later run in the same /work sees it.
 */
export function runOffline(ws: string, cmd: string, timeoutMs: number, opts: { name?: string; overlay?: string; restore?: boolean } = {}): Promise<DockerResult> {
  const name = opts.name ?? `grade-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const overlay = opts.overlay ? ["-v", `${opts.overlay}:/overlay:ro`] : [];
  const save = "(cd /overlay && find . -type f -print0) >/tmp/ov && { tar -C /work --null -T /tmp/ov --ignore-failed-read -cf /tmp/ov.tar 2>/dev/null; true; }";
  const undo = "(cd /work && xargs -0 rm -f </tmp/ov && tar -xf /tmp/ov.tar)";
  const script = !opts.overlay ? cmd
    : opts.restore ? `${save} && cp -r --remove-destination /overlay/. /work/ && { (${cmd}); s=$?; ${undo}; exit $s; }`
    : `cp -r /overlay/. /work/ && { ${cmd}; }`;
  return docker(["run", "--rm", "--name", name, "--network", "none", ...GRADE_CONTAINMENT, ...CONTAINER_LIMITS,
    "-v", `${ws}:/work`, ...overlay, AGENT_IMAGE, "bash", "-lc", script], timeoutMs, name);
}
