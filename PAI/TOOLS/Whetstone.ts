#!/usr/bin/env bun
/**
 * Whetstone launcher: read one public web page as framed, sanitized Markdown, from a headless host.
 * The fetcher's source lives at PAI/TOOLS/whetstone/ next to this file, tracked in the PAI repo (the
 * standalone whetstone repo was mothballed 2026-12-11), and a public PAI release ships it there. Edit it
 * in place. The location is fixed, so nothing in the environment chooses which code runs. Its one
 * host-local piece is curl-impersonate: bun PAI/TOOLS/whetstone/scripts/install-curl-impersonate.ts. This launcher adds the PAI parts: the jail switch, the optional GitHub token,
 * and the observability log.
 *
 * Environment hygiene: Bun auto-loads `.env` and `bunfig.toml` (including `preload` scripts) from the
 * caller's cwd, so a directory an agent happens to be in could set PATH or HOME, or run code inside this
 * process before main(), which holds the token and calls sudo. The launcher refuses to run unless started
 * with `--no-env-file --config=/dev/null` (the `whetstone` shim does this, from `/`), calls sudo and bun by
 * absolute path, and starts the child in `/` with a fixed PATH.
 *
 *   bun --no-env-file --config=/dev/null PAI/TOOLS/Whetstone.ts fetch <url> [--max-chars N] [--out NAME]
 *   bun --no-env-file --config=/dev/null PAI/TOOLS/Whetstone.ts jail-status
 *   (also on PATH as `whetstone`)
 *
 * Jail: once `sudo bash <repo>/scripts/install-jail.sh` has run, every call runs as uid `whetstone`
 * through `sudo -n -u whetstone /usr/local/lib/whetstone/run`, and nftables keeps that uid off the LAN,
 * Tailscale and loopback. The wrapper's presence switches this on, as with AgyJail; after that there
 * is no fallback: if sudo fails, nothing runs. Before the install, calls run as you with a warning.
 *
 * GitHub token: for github.com URLs, `GITHUB_TOKEN` or passage `api/github` (if either exists) is
 * written to the fetcher's stdin. It never goes in argv, the environment of the child, or a log.
 * If the caller passes `--github-token-stdin` itself and pipes the token in, the launcher hands
 * its own stdin straight to the fetcher (byte for byte) and looks no token up at all.
 *
 * Log: one line per call to MEMORY/OBSERVABILITY/whetstone.jsonl: host, route, status, bytes, robots
 * verdict, exit code, duration, jailed. No content, no path, no query string.
 *
 * Exit codes are the fetcher's (0 page · 2 usage · 3 refused by policy · 4 fetch failed), plus 5 when
 * the jail is installed but can't be used: sudo fails, user `whetstone` exists but the wrapper is gone,
 * or the jail is stale (below), and 6 when Whetstone isn't installed at all (no jail and no fetcher in either location). It's optional:
 * the public install offers it on Linux x86_64 only. Callers treat 6 like 4: use the next route.
 *
 * Stale jail: the jail runs a root-owned snapshot in /opt/whetstone. Its VERSION file records a hash of
 * src/, and the installed bwrap sandbox is compared byte for byte with scripts/sandbox.sh; when either
 * differs (or VERSION is missing), the launcher refuses to fetch (exit 5, fail closed since 2026-12-14): the
 * stale copy can be missing security fixes, as on 2026-12-14, when a sync brought a link-spoof escape fix
 * the jail didn't have yet. The log line says `jail_stale`. Fix: re-run install-jail.sh. There is no override flag;
 * an agent could pass one as easily as it reads this.
 *
 * `jail-status` reports the same check without fetching anything, for the ~/.claude sync step: exit 0 when
 * there's nothing to do (jail current, or no jail installed), 5 when the jail is stale or broken.
 */
import { createHash } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "fs";
import { userInfo } from "os";
import { dirname, join, relative } from "path";
import { getSecret } from "./lib/secrets";

const WRAPPER = "/usr/local/lib/whetstone/run";
const SUDO = "/usr/bin/sudo";
const CHILD_PATH = "/usr/bin:/bin";
/** The installed fetcher: fixed, next to this file. */
const REPO = join(import.meta.dir, "whetstone");
const LOG = join(import.meta.dir, "..", "MEMORY", "OBSERVABILITY", "whetstone.jsonl");
const JAIL_VERSION = "/opt/whetstone/VERSION";
const JAIL_SANDBOX = "/usr/local/lib/whetstone/sandbox";

/** Is the jail installed, missing after an install (fail closed), or never installed? */
export function jailState(wrapperExists: boolean, passwd: string): "jailed" | "broken" | "none" {
  if (wrapperExists) return "jailed";
  // Once user whetstone exists, the jail was installed: a missing wrapper is breakage, not a reason to
  // run as the owner (ISC-24, SDR F3).
  return passwd.split("\n").some((line) => line.startsWith("whetstone:")) ? "broken" : "none";
}

/** sha256 over `<sha256>  ./<path>` lines sorted by path: the same value install-jail.sh computes with sha256sum. */
export function srcHash(srcDir: string): string {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
    }
  };
  walk(srcDir);
  const rows = files
    .map((path) => `./${relative(srcDir, path)}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    .map((rel) => `${createHash("sha256").update(readFileSync(join(srcDir, rel))).digest("hex")}  ${rel}\n`);
  return createHash("sha256").update(rows.join("")).digest("hex");
}

/**
 * True when the installed bwrap sandbox differs from the repo's scripts/sandbox.sh. The VERSION hash
 * covers src/ only, so a sandbox fix (2026-12-08: --remount-ro /) went undetected until reinstall.
 * Compares the installed file itself, so a hand edit to it shows too. Either file unreadable → unknown.
 */
export function sandboxStale(installed: string, repoSandbox: string): boolean {
  try {
    return !readFileSync(installed).equals(readFileSync(repoSandbox));
  } catch {
    return false;
  }
}

/**
 * True when the jail's recorded src hash differs from the repo's. Called only when the jail is installed,
 * so a missing or hashless VERSION means an install from before the VERSION stamp (and the SDR fixes that
 * came with it): stale. Found 2026-12-08: the Dec 4 06:52 jail had no VERSION, read as "not stale", and
 * ran pre-SDR code (no bwrap sandbox) for four days. A missing repo is unknown, not stale.
 */
export function jailStale(versionFile: string, repoSrc: string): boolean {
  let recorded: string | undefined;
  try {
    recorded = readFileSync(versionFile, "utf8").match(/^src_sha256=([0-9a-f]{64})$/m)?.[1];
  } catch {
    return true;
  }
  if (recorded === undefined) return true;
  try {
    return recorded !== srcHash(repoSrc);
  } catch {
    return false;
  }
}

/** Which parts of the installed jail are older than the repo: "src/", "scripts/sandbox.sh", both, or none. */
export function staleParts(versionFile: string, repoSrc: string, installedSandbox: string, repoSandbox: string): string[] {
  return [jailStale(versionFile, repoSrc) ? "src/" : "", sandboxStale(installedSandbox, repoSandbox) ? "scripts/sandbox.sh" : ""].filter(Boolean);
}

export const JAIL_UNUSABLE = 5;

/** The verdict both `fetch` and `jail-status` act on: exit 0 means proceed (fetch) or nothing to do (status). */
export function jailVerdict(state: "jailed" | "broken" | "none", stale: string[], repo = REPO): { exit: number; message: string } {
  const fix = `sudo bash ${repo}/scripts/install-jail.sh`;
  if (state === "broken") return { exit: JAIL_UNUSABLE, message: `whetstone: user whetstone exists but ${WRAPPER} is missing; refusing to run unjailed. Re-run: ${fix}` };
  if (state === "none") return { exit: 0, message: `whetstone: no jail installed (calls run as you; to add the kernel egress layer: ${fix})` };
  if (stale.length > 0) return { exit: JAIL_UNUSABLE, message: `whetstone: the jail runs an older copy of ${stale.join(" and ")} than ${repo}; refusing to fetch with it. Re-run: ${fix}` };
  return { exit: 0, message: "whetstone: jail current" };
}

/** `jail-status` output: the verdict, plus what VERSION says was installed. */
export function jailStatusReport(verdict: { message: string }, versionText: string | null): string {
  const field = (k: string) => versionText?.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];
  const installed = versionText === null ? "" : `\ninstalled: commit ${field("commit") ?? "?"} at ${field("installed") ?? "?"}`;
  return `${verdict.message}${installed}`;
}

export interface LogLine {
  ts: string;
  host: string | null;
  route: string | null;
  status: number | null;
  bytes: number | null;
  robots: string | null;
  exit: number;
  duration_ms: number;
  jailed: boolean;
  /** sha256 of the page body, from the provenance header: ties an agent's action to what it read. */
  sha256: string | null;
  jail_stale?: boolean;
}

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** Build the log line from the fetcher's provenance header (everything before the first blank line). */
export function logLine(argv: string[], stdout: string, exit: number, durationMs: number, jailed: boolean, now = new Date()): LogLine {
  const header = new Map<string, string>();
  for (const line of stdout.split("\n\n")[0]?.split("\n") ?? []) {
    const m = line.match(/^([a-z0-9_]+): (.*)$/);
    if (m) header.set(m[1]!, m[2]!);
  }
  const requested = argv.find((a, i) => i > 0 && !a.startsWith("-") && !/^\d+$/.test(a) && argv[i - 1] !== "--out");
  const ok = exit === 0 && header.has("status");
  return {
    ts: now.toISOString(),
    // The page's host, never its path or query. For a GitHub route this is github.com, not the API host.
    host: hostOf(ok ? header.get("url") : requested),
    route: ok ? header.get("route") ?? null : null,
    status: ok ? Number(header.get("status")) : null,
    bytes: ok ? Number.parseInt(header.get("bytes") ?? "", 10) : null,
    robots: ok ? header.get("robots") ?? null : null,
    exit,
    duration_ms: Math.round(durationMs),
    jailed,
    sha256: ok && /^[0-9a-f]{64}$/.test(header.get("sha256") ?? "") ? header.get("sha256")! : null,
  };
}

export function isGithub(argv: string[]): boolean {
  return argv.some((a) => /^https?:\/\/(www\.)?github\.com\//i.test(a));
}

export interface SpawnPlan {
  cmd: string[];
  env: Record<string, string>;
  stdin: string | null;
}

/** What to run, with what environment, and what goes on stdin. The token only ever lands in stdin. */
export function spawnPlan(
  argv: string[],
  jailed: boolean,
  token: string | null,
  parentEnv: Record<string, string | undefined>,
  repo = REPO,
  bunPath = process.execPath,
): SpawnPlan {
  const args = token ? [...argv, "--github-token-stdin"] : argv;
  // Absolute paths only: a PATH from anywhere can't substitute the program that gets the token on stdin.
  const cmd = jailed
    ? [SUDO, "-n", "-u", "whetstone", WRAPPER, ...args]
    : [bunPath, "--no-env-file", join(repo, "src", "cli.ts"), ...args];
  // The child's environment: the jailed wrapper clears its own; unjailed, pass only what bun needs.
  const env: Record<string, string> = jailed
    ? { PATH: CHILD_PATH }
    : { PATH: CHILD_PATH, HOME: userInfo().homedir, XDG_RUNTIME_DIR: parentEnv.XDG_RUNTIME_DIR ?? "" };
  return { cmd, env, stdin: token ? `${token}\n` : null };
}

/** The child's stdin: a token the launcher found is piped in; a caller-supplied flag inherits the launcher's stdin byte for byte; otherwise closed. */
export function stdinMode(argv: string[], plan: SpawnPlan): "pipe" | "inherit" | "ignore" {
  if (plan.stdin) return "pipe";
  return argv.includes("--github-token-stdin") ? "inherit" : "ignore";
}

/** Exit code to report. When the jail is installed and sudo itself failed, the fetcher never ran: 5, no fallback. */
export function resolveExit(jailed: boolean, code: number, stderr: string): number {
  // sudo also prints warnings that don't stop the command (finding 9629fade); only a sudo line that
  // isn't one of those means sudo itself failed.
  const fatal = stderr.split("\n").some((l) => l.startsWith("sudo:") && !SUDO_WARNINGS.test(l));
  return jailed && code === 1 && fatal ? 5 : code;
}

export const NOT_INSTALLED = 6;

/** Unjailed calls run the repo's cli.ts; without it (and without a jail) Whetstone isn't installed. */
export function notInstalled(jailed: boolean, cliExists: boolean): boolean {
  return !jailed && !cliExists;
}

/** sudo messages that are warnings, not failures: the command still ran. */
const SUDO_WARNINGS = /^sudo: (unable to resolve host|setrlimit\(RLIMIT_CORE\)|unable to send audit message)/;

/** True when Bun may have loaded a `.env` or a `bunfig.toml` (and its preloads) from the cwd into this process. */
export function envFileRisk(execArgv: string[]): boolean {
  return !execArgv.includes("--no-env-file") || !execArgv.includes("--config=/dev/null");
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (envFileRisk(process.execArgv)) {
    console.error("whetstone: start the launcher with `bun --no-env-file --config=/dev/null` (or use the `whetstone` command): a .env or bunfig.toml in the current directory could otherwise redirect it");
    return 2;
  }
  const state = jailState(existsSync(WRAPPER), readFileSync("/etc/passwd", "utf8"));
  const stale = state === "jailed" ? staleParts(JAIL_VERSION, join(REPO, "src"), JAIL_SANDBOX, join(REPO, "scripts", "sandbox.sh")) : [];
  const verdict = jailVerdict(state, stale);
  if (argv[0] === "jail-status") {
    let versionText: string | null = null;
    try {
      versionText = readFileSync(JAIL_VERSION, "utf8");
    } catch {}
    console.log(jailStatusReport(verdict, state === "none" ? null : versionText));
    return verdict.exit;
  }
  if (verdict.exit !== 0) {
    // Broken or stale jail: fail closed. Nothing runs, unjailed or otherwise.
    console.error(verdict.message);
    if (stale.length > 0) writeLog({ ...logLine(argv, "", verdict.exit, 0, true), jail_stale: true });
    return verdict.exit;
  }
  const jailed = state === "jailed";
  if (notInstalled(jailed, existsSync(join(REPO, "src", "cli.ts")))) {
    console.error(`whetstone: not installed (optional; no jail, and no fetcher at ${REPO}). Use the next route (Playwright MCP).`);
    return NOT_INSTALLED;
  }
  if (!jailed) {
    console.error(`whetstone: running as you, unjailed (kernel egress layer not installed: sudo bash ${REPO}/scripts/install-jail.sh)`);
  }
  const token = isGithub(argv) && !argv.includes("--github-token-stdin") ? getSecret("GITHUB_TOKEN", "api/github") : null;
  const plan = spawnPlan(argv, jailed, token, process.env);

  const started = performance.now();
  const proc = Bun.spawn(plan.cmd, { cwd: "/", env: plan.env, stdin: stdinMode(argv, plan), stdout: "pipe", stderr: "pipe" });
  if (plan.stdin && proc.stdin) {
    proc.stdin.write(plan.stdin);
    await proc.stdin.end();
  }
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const exit = resolveExit(jailed, code, stderr);
  if (exit === 5 && code !== 5) {
    // sudo itself failed: the fetcher never ran. Fail closed; never retry unjailed.
    console.error(`whetstone: sudo to uid whetstone failed, nothing ran: ${stderr.trim()}`);
  } else {
    if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`);
    if (stderr) process.stderr.write(stderr);
  }
  writeLog(logLine(argv, stdout, exit, performance.now() - started, jailed));
  return exit;
}

function writeLog(line: LogLine): void {
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    appendFileSync(LOG, `${JSON.stringify(line)}\n`);
  } catch {
    // Logging is observability, not a gate: a full disk shouldn't hide the page.
  }
}

if (import.meta.main) process.exit(await main());
