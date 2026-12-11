#!/usr/bin/env bun
/**
 * whetstone fetch <url> [--max-chars N] [--out NAME] [--github-token-stdin]
 *
 * Prints the page as framed, sanitized Markdown with a provenance header.
 *   --max-chars N           characters of content printed (default 40000)
 *   --out NAME              also write the full framed text to $XDG_RUNTIME_DIR/whetstone/NAME (tmpfs; swept after 24 h)
 *   --github-token-stdin    read a GitHub token from stdin for the GitHub route (never from argv or the environment)
 *
 * Routes: github.com repo, tree and blob URLs are read as source from the GitHub API (robots not
 * consulted: an official API is governed by its terms). Everything else is the generic fetch, with
 * the AI-agent robots check on every hop.
 *
 * Exit codes: 0 page printed · 2 usage · 3 refused by policy (address, scheme, port, Reddit, robots) · 4 fetch failed
 *
 * There is deliberately no flag or environment variable that weakens a check.
 */
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { FetchError, safeFetch, type FetchOptions, type FetchResult } from "./fetch";
import { frame, frameDetail } from "./format";
import { githubHeaders, githubMarkdown, githubRoute, parseToken, type GithubRoute } from "./github";
import { renderHtml } from "./render";
import { robotsChecker } from "./robots";
import { Refusal } from "./target";

const USAGE = "usage: whetstone fetch <url> [--max-chars N] [--out NAME] [--github-token-stdin]";
const DEFAULT_MAX_CHARS = 40_000;
const SWEEP_MS = 24 * 3600 * 1000;

export interface Args {
  url: string;
  maxChars: number;
  out: string | null;
  tokenOnStdin: boolean;
}

export function parseArgs(argv: string[]): Args {
  const [verb, ...rest] = argv;
  if (verb !== "fetch") throw new UsageError(USAGE);
  let url: string | null = null;
  let maxChars = DEFAULT_MAX_CHARS;
  let out: string | null = null;
  let tokenOnStdin = false;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--max-chars") {
      const n = Number(rest[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 2_000_000) throw new UsageError("--max-chars takes a whole number from 1 to 2000000");
      maxChars = n;
    } else if (arg === "--out") {
      const name = rest[++i] ?? "";
      if (!/^[\w.-]{1,100}$/.test(name) || name.startsWith(".")) throw new UsageError("--out takes a plain file name (letters, digits, . _ -), not a path");
      out = name;
    } else if (arg === "--github-token-stdin") {
      tokenOnStdin = true;
    } else if (arg.startsWith("-")) {
      throw new UsageError(`unknown option ${arg}\n${USAGE}`);
    } else if (url === null) {
      url = arg;
    } else {
      throw new UsageError(`one URL per call\n${USAGE}`);
    }
  }
  if (!url) throw new UsageError(USAGE);
  return { url, maxChars, out, tokenOnStdin };
}

class UsageError extends Error {}

function sniffCharset(body: Uint8Array): string | null {
  const head = new TextDecoder("latin1").decode(body.subarray(0, 4096));
  return head.match(/<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i)?.[1]?.toLowerCase() ?? null;
}

export function decodeBody(result: Pick<FetchResult, "body" | "charset">): string {
  for (const label of [result.charset, sniffCharset(result.body), "utf-8"]) {
    if (!label) continue;
    try {
      return new TextDecoder(label).decode(result.body);
    } catch {
      // unknown label: try the next one
    }
  }
  return new TextDecoder().decode(result.body);
}

function outputDir(): string {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime) throw new UsageError("--out needs XDG_RUNTIME_DIR (a per-user tmpfs) to be set");
  const dir = join(runtime, "whetstone");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (Date.now() - statSync(path).mtimeMs > SWEEP_MS) unlinkSync(path);
    } catch {
      // raced with another run
    }
  }
  return dir;
}

interface Page {
  result: FetchResult;
  title: string;
  markdown: string;
  route: "generic" | "github";
  robots: "allowed" | "unavailable" | "not-checked";
}

async function fetchGithub(route: GithubRoute, token: string | null, fetchOptions: FetchOptions): Promise<Page> {
  const result = await safeFetch(route.apiUrl, { ...fetchOptions, headersFor: githubHeaders(token) });
  return { result, title: route.title, markdown: githubMarkdown(decodeBody(result), route), route: "github", robots: "not-checked" };
}

async function fetchGeneric(url: string, fetchOptions: FetchOptions): Promise<Page> {
  const robots = robotsChecker(fetchOptions);
  const result = await safeFetch(url, { ...fetchOptions, checkHop: robots.check });
  const text = decodeBody(result);
  const isHtml = result.contentType === "text/html" || result.contentType === "application/xhtml+xml";
  const { title, markdown } = isHtml ? await renderHtml(text, result.finalUrl) : { title: "", markdown: text };
  return { result, title, markdown, route: "generic", robots: robots.verdict() };
}

async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Bun.stdin.stream()) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > 4096) throw new UsageError("stdin is too long for a token");
  }
  return Buffer.concat(chunks).toString("utf8");
}

export interface RunSeams {
  /** Test seam: fixture resolver and ports. The command line never reaches it. */
  fetchOptions?: FetchOptions;
  readStdin?: () => Promise<string>;
}

export async function run(argv: string[], seams: RunSeams = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const fetchOptions = seams.fetchOptions ?? {};
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    return { code: 2, stdout: "", stderr: (error as Error).message };
  }
  try {
    // The token lives in this function's memory only: never logged, never put in argv, env or a URL.
    const token = args.tokenOnStdin ? parseToken(await (seams.readStdin ?? readStdin)()) : null;
    let route: GithubRoute | null = null;
    try {
      route = githubRoute(new URL(args.url));
    } catch {
      // not a URL: the generic path refuses it with the proper message
    }
    let page: Page;
    if (route) {
      try {
        page = await fetchGithub(route, token, fetchOptions);
      } catch (error) {
        // No README, rate-limited, or private without a token: read the page itself instead.
        if (!(error instanceof FetchError)) throw error;
        page = await fetchGeneric(args.url, fetchOptions);
      }
    } else {
      page = await fetchGeneric(args.url, fetchOptions);
    }
    const { result } = page;
    const provenance = {
      requestedUrl: args.url,
      finalUrl: result.finalUrl,
      status: result.status,
      route: page.route,
      fetchedAt: new Date(),
      sha256: new Bun.CryptoHasher("sha256").update(result.body).digest("hex"),
      bytes: result.body.length,
      truncated: result.truncated,
      robots: page.robots,
    };
    const shown = frame(page.title, page.markdown, provenance, args.maxChars);
    let stdout = shown.text;
    if (args.out) {
      const path = join(outputDir(), args.out);
      writeFileSync(path, frame(page.title, page.markdown, provenance, Number.MAX_SAFE_INTEGER).text, { mode: 0o640 });
      stdout += `\n\nfull text (${shown.totalChars} characters): ${path}`;
    }
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    // Our words inline; anything the network supplied, framed (SDR F2).
    const withDetail = (text: string, detail: string | null) => (detail ? `${text}\n${frameDetail(detail)}` : text);
    if (error instanceof Refusal) return { code: 3, stdout: "", stderr: withDetail(`refused: ${error.message}`, error.detail) };
    if (error instanceof FetchError) return { code: 4, stdout: "", stderr: withDetail(error.message, error.detail) };
    if (error instanceof UsageError) return { code: 2, stdout: "", stderr: error.message };
    if (error instanceof Error && error.message.includes("GitHub token")) return { code: 2, stdout: "", stderr: error.message };
    throw error;
  }
}

if (import.meta.main) {
  const { code, stdout, stderr } = await run(process.argv.slice(2));
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exit(code);
}
