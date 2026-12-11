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
 * the jail is installed but can't be used: sudo fails, or user `whetstone` exists but the wrapper is gone,
 * and 6 when Whetstone isn't installed at all (no jail and no fetcher in either location). It's optional:
 * the public install offers it on Linux x86_64 only. Callers treat 6 like 4: use the next route.
 *
 * Stale jail: the jail runs a root-owned snapshot in /opt/whetstone. Its VERSION file records a hash of
 * src/, and the installed bwrap sandbox is compared byte for byte with scripts/sandbox.sh; when either
 * differs (or VERSION is missing), a warning naming the part goes to stderr and the log line says `jail_stale`.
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
 * True when the jail's recorded src hash differs from the repo's. Called only when the jail is installed,
 * so a missing or hashless VERSION means an install from before the VERSION stamp (and the SDR fixes that
 * came with it): stale. Found 2026-12-08: the Dec 4 06:52 jail had no VERSION, read as "not stale", and
 * ran pre-SDR code (no bwrap sandbox) for four days. A missing repo is unknown, not stale.
 */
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
  if (state === "broken") {
    console.error(`whetstone: user whetstone exists but ${WRAPPER} is missing; refusing to run unjailed. Re-run: sudo bash ${REPO}/scripts/install-jail.sh`);
    return 5;
  }
  const jailed = state === "jailed";
  if (notInstalled(jailed, existsSync(join(REPO, "src", "cli.ts")))) {
    console.error(`whetstone: not installed (optional; no jail, and no fetcher at ${REPO}). Use the next route (Playwright MCP).`);
    return NOT_INSTALLED;
  }
  if (!jailed) {
    console.error(`whetstone: running as you, unjailed (kernel egress layer not installed: sudo bash ${REPO}/scripts/install-jail.sh)`);
  }
  const staleParts = jailed
    ? [jailStale(JAIL_VERSION, join(REPO, "src")) ? "src/" : "", sandboxStale(JAIL_SANDBOX, join(REPO, "scripts", "sandbox.sh")) ? "scripts/sandbox.sh" : ""].filter(Boolean)
    : [];
  const stale = staleParts.length > 0;
  if (stale) {
    console.error(`whetstone: the jail runs an older copy of ${staleParts.join(" and ")} than ${REPO}; re-run sudo bash ${REPO}/scripts/install-jail.sh`);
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
  try {
    mkdirSync(dirname(LOG), { recursive: true });
    const line = logLine(argv, stdout, exit, performance.now() - started, jailed);
    if (stale) line.jail_stale = true;
    appendFileSync(LOG, `${JSON.stringify(line)}\n`);
  } catch {
    // Logging is observability, not a gate: a full disk shouldn't hide the page.
  }
  return exit;
}

if (import.meta.main) process.exit(await main());
