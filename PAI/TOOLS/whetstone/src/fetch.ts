/**
 * SafeFetch: fetch one public http(s) page through curl-impersonate, with the address check applied
 * to every hop.
 *
 * - The host is resolved here, checked, and curl is pinned to that IP with --connect-to, so curl never
 *   does its own DNS lookup and DNS rebinding can't swap the address after the check.
 * - Redirects are followed here (curl gets --max-redirs 0), so each target is parsed, policy-checked,
 *   resolved and checked again.
 * - curl runs with -q (no .curlrc), an empty environment (no *_PROXY), and http/https only.
 * - The whole fetch has one deadline; the body is capped and non-text responses are refused as soon as
 *   their headers arrive.
 *
 * `FetchOptions` is an internal seam for tests (fixture servers live on loopback and odd ports), plus
 * `checkHop`, which the CLI uses to run the robots check on every hop. No option is exposed as a flag.
 */
import { lookup } from "node:dns/promises";
import { join } from "path";
import { isPublicAddress } from "./address";
import { ALLOWED_PORTS, checkHostPolicy, parseTarget, Refusal, type Target } from "./target";

export const MAX_BYTES = 2 << 20;
export const MAX_REDIRECTS = 5;
export const DEADLINE_MS = 30_000;
export const IMPERSONATE = "safari270";
export const CURL_BIN = join(import.meta.dir, "..", "vendor", "curl-impersonate", "curl-impersonate");

/** A failed fetch. Like Refusal, network-derived text goes in `detail`, never in `message`. */
export class FetchError extends Error {
  constructor(message: string, readonly detail: string | null = null) {
    super(message);
  }
}

export type Resolver = (host: string) => Promise<string[]>;

export interface FetchOptions {
  resolver?: Resolver;
  isAllowed?: (ip: string) => boolean;
  allowedPorts?: Set<number>;
  deadlineMs?: number;
  maxBytes?: number;
  curlBin?: string;
  /**
   * Extra request headers for one hop, sent to curl on stdin (`-H @-`) so nothing secret reaches argv.
   * Called per hop, so a redirect to another host doesn't inherit them unless the caller says so.
   */
  headersFor?: (target: Target) => string[];
  /** Runs after a hop's target passes the URL and host policy and before any connection to it. */
  checkHop?: (target: Target) => Promise<void>;
}

export interface FetchResult {
  requestedUrl: string;
  finalUrl: string;
  status: number;
  contentType: string;
  /** False when the server sent no Content-Type, so contentType is only the text/html default. */
  typed: boolean;
  /** The charset parameter of Content-Type, if any. */
  charset: string | null;
  ip: string;
  hops: number;
  body: Uint8Array;
  truncated: boolean;
}

const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

const TEXT_TYPES = /^(text\/|application\/(xhtml\+xml|xml|json|ld\+json|rss\+xml|atom\+xml|javascript|vnd\.github\.raw)$)/;

export function isTextType(contentType: string): boolean {
  return TEXT_TYPES.test(contentType);
}

/** Resolve `target` and return the one address curl will be pinned to. */
export async function resolvePinned(target: Target, opts: Required<Pick<FetchOptions, "resolver" | "isAllowed">>, deadline: number): Promise<string> {
  if (target.literalIp) {
    if (!opts.isAllowed(target.literalIp)) throw new Refusal(`${target.literalIp} is not a public address`, "address");
    return target.literalIp;
  }
  const remaining = Math.max(1, Math.min(5_000, deadline - Date.now()));
  let addresses: string[];
  try {
    addresses = await Promise.race([
      opts.resolver(target.host),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("DNS timeout")), remaining)),
    ]);
  } catch (error) {
    throw new Refusal("could not resolve the host", "dns", `${target.host}: ${(error as Error).message}`);
  }
  if (addresses.length === 0) throw new Refusal("could not resolve the host", "dns", target.host);
  // Prefer IPv4: many hosts have no IPv6 route.
  const ip = addresses.find((a) => !a.includes(":")) ?? addresses[0]!;
  if (!opts.isAllowed(ip)) throw new Refusal(`the host resolves to ${ip}, which is not a public address`, "address", target.host);
  return ip;
}

export function curlArgv(bin: string, target: Target, ip: string, remainingMs: number, headersOnStdin = false): string[] {
  const pinned = ip.includes(":") ? `[${ip}]` : ip;
  return [
    bin,
    "-q", // must be first: ignore any .curlrc
    "--impersonate", IMPERSONATE,
    "--compressed",
    "-sS",
    "-i",
    "--proto", "=http,https",
    "--proto-redir", "=http,https",
    "--max-redirs", "0",
    "--noproxy", "*",
    "--connect-to", `::${pinned}:${target.port}`,
    "--connect-timeout", String(Math.max(1, Math.min(10, Math.ceil(remainingMs / 1000)))),
    "--max-time", String(Math.max(1, Math.ceil(remainingMs / 1000))),
    ...(headersOnStdin ? ["-H", "@-"] : []),
    // No --max-filesize: it aborts with no body when Content-Length is large. The cap is enforced on the
    // decompressed stream in runCurl, which kills curl at maxBytes.
    "--globoff", // WHATWG URL leaves [] (and {} in queries) unencoded; without this curl would glob-expand
    // the URL after the policy and robots checks ran on the unexpanded form.
    "--",
    target.url.href,
  ];
}

interface Response1 {
  status: number;
  headers: Map<string, string>;
  body: Uint8Array;
  truncated: boolean;
}

function parseHeaderBlock(block: string): { status: number; headers: Map<string, string> } {
  const lines = block.split("\r\n");
  const statusMatch = lines[0]?.match(/^HTTP\/[\d.]+\s+(\d{3})/);
  if (!statusMatch) throw new FetchError("unexpected response start", lines[0]?.slice(0, 60) ?? "");
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { status: Number(statusMatch[1]), headers };
}

const CRLF2 = new Uint8Array([13, 10, 13, 10]);

function indexOfSeq(haystack: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (haystack[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

async function runCurl(argv: string[], remainingMs: number, maxBytes: number, headers: string[]): Promise<Response1> {
  for (const header of headers) {
    if (!/^[A-Za-z0-9-]+: [\x20-\x7e]+$/.test(header)) throw new FetchError("refusing a malformed request header");
  }
  const proc = Bun.spawn(argv, { env: {}, stdin: headers.length ? "pipe" : "ignore", stdout: "pipe", stderr: "pipe" });
  if (headers.length && proc.stdin) {
    proc.stdin.write(headers.join("\n") + "\n");
    await proc.stdin.end();
  }
  const killer = setTimeout(() => proc.kill("SIGKILL"), remainingMs + 500);
  const reader = proc.stdout.getReader();
  let buffer = new Uint8Array(0);
  let head: { status: number; headers: Map<string, string> } | null = null;
  let truncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        const next = new Uint8Array(buffer.length + value.length);
        next.set(buffer);
        next.set(value, buffer.length);
        buffer = next;
      }
      // Header blocks: skip 1xx interim responses.
      while (!head) {
        const end = indexOfSeq(buffer, CRLF2);
        if (end < 0) break;
        const parsed = parseHeaderBlock(new TextDecoder().decode(buffer.subarray(0, end)));
        buffer = buffer.subarray(end + 4);
        if (parsed.status >= 200 || parsed.status < 100) {
          head = parsed;
          const isRedirect = parsed.status >= 300 && parsed.status < 400;
          const type = (parsed.headers.get("content-type") ?? "text/html").split(";")[0]!.trim().toLowerCase();
          if (!isRedirect && parsed.status < 400 && !isTextType(type)) {
            proc.kill("SIGKILL");
            throw new Refusal("not a text page", "url", type);
          }
          if (isRedirect) {
            proc.kill("SIGKILL");
            return { ...parsed, body: new Uint8Array(0), truncated: false };
          }
        }
      }
      if (head && buffer.length >= maxBytes) {
        buffer = buffer.subarray(0, maxBytes);
        truncated = true;
        proc.kill("SIGKILL");
        break;
      }
      if (done) break;
    }
  } finally {
    clearTimeout(killer);
    reader.releaseLock();
  }
  const exitCode = await proc.exited;
  if (!head) {
    const stderr = (await new Response(proc.stderr).text()).trim().replace(/^curl: \(\d+\) /, "");
    throw new FetchError("could not load the page", stderr || `curl exited ${exitCode}`);
  }
  if (!truncated && exitCode !== 0) {
    const stderr = (await new Response(proc.stderr).text()).trim();
    // A body cut short by the deadline is an error, not a page.
    throw new FetchError("could not load the page", stderr || `curl exited ${exitCode}`);
  }
  return { ...head, body: buffer, truncated };
}

export async function safeFetch(raw: string, options: FetchOptions = {}): Promise<FetchResult> {
  const opts = {
    resolver: options.resolver ?? systemResolver,
    isAllowed: options.isAllowed ?? isPublicAddress,
    allowedPorts: options.allowedPorts ?? ALLOWED_PORTS,
    maxBytes: options.maxBytes ?? MAX_BYTES,
    curlBin: options.curlBin ?? CURL_BIN,
  };
  const deadline = Date.now() + (options.deadlineMs ?? DEADLINE_MS);
  let address = raw;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const target = parseTarget(address, { isAllowed: opts.isAllowed, allowedPorts: opts.allowedPorts });
    checkHostPolicy(target);
    if (options.checkHop) await options.checkHop(target);
    const ip = await resolvePinned(target, opts, deadline);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new FetchError("could not load the page: timed out");
    const headers = options.headersFor?.(target) ?? [];
    const argv = curlArgv(opts.curlBin, target, ip, remaining, headers.length > 0);
    const response = await runCurl(argv, remaining, opts.maxBytes, headers);
    const location = response.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      address = new URL(location, target.url).href;
      continue;
    }
    if (response.status >= 400) throw new FetchError(`could not load the page: HTTP ${response.status}`);
    // Its body was never read, so there is no page to return (485a89b9).
    if (response.status >= 300) throw new FetchError(`could not load the page: HTTP ${response.status} with no redirect to follow`);
    return {
      requestedUrl: raw,
      finalUrl: target.url.href,
      status: response.status,
      contentType: (response.headers.get("content-type") ?? "text/html").split(";")[0]!.trim().toLowerCase(),
      typed: response.headers.has("content-type"),
      charset: response.headers.get("content-type")?.match(/charset\s*=\s*"?([\w.:-]+)/i)?.[1]?.toLowerCase() ?? null,
      ip,
      hops: hop,
      body: response.body,
      truncated: response.truncated,
    };
  }
  throw new FetchError("could not load the page: too many redirects");
}
