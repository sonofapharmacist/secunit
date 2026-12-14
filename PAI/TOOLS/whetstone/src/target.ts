/**
 * Turn a user-supplied URL into a checked fetch target, or a refusal.
 *
 * WHATWG URL parsing normalizes the IPv4 tricks (decimal 167772161, octal 012.0.0.1, hex 0xa.0.0.1,
 * short forms 10.1) into dotted quads before we see them, so the address check sees the real address.
 */
import { isPublicAddress, parseIPv4, parseIPv6 } from "./address";

export const ALLOWED_PORTS = new Set([80, 443]);

/**
 * A policy refusal. `message` is Whetstone's own text. `detail` holds anything that came from the network
 * (a redirect target, a host name, a robots rule, a content type): the CLI prints it framed as untrusted,
 * never inline, so a site can't put words in Whetstone's mouth (SDR F2).
 */
export class Refusal extends Error {
  constructor(
    message: string,
    readonly code: "address" | "scheme" | "port" | "url" | "reddit" | "robots" | "dns",
    readonly detail: string | null = null,
  ) {
    super(message);
  }
}

export interface Target {
  url: URL;
  host: string; // hostname without brackets
  port: number;
  /** Set when the host is an IP literal. */
  literalIp: string | null;
}

export interface TargetPolicy {
  isAllowed: (ip: string) => boolean;
  allowedPorts: Set<number>;
}

const DEFAULT_POLICY: TargetPolicy = { isAllowed: isPublicAddress, allowedPorts: ALLOWED_PORTS };

export function parseTarget(raw: string, policy: TargetPolicy = DEFAULT_POLICY): Target {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Refusal("not a valid URL", "url", raw);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Refusal("only http and https are fetched", "scheme", url.protocol);
  }
  if (url.username || url.password) {
    // Credentials in a URL leak into logs and Referer headers; nothing legitimate needs them here.
    throw new Refusal("URLs with embedded credentials are refused", "url");
  }
  // WHATWG URL keeps a trailing dot on domain hosts (the fully-qualified spelling); it names the same
  // host, so normalize it away before the address and refusal checks can be spelling-defeated.
  // A plain scan: /\.+$/ is quadratic on a long run of dots that doesn't end the name (fb1cd3ca).
  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  let end = hostname.length;
  while (end > 0 && hostname[end - 1] === ".") end--;
  const host = hostname.slice(0, end);
  if (!host) throw new Refusal("URL has no host", "url");
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!policy.allowedPorts.has(port)) throw new Refusal(`port ${port} is refused (only 80 and 443)`, "port");

  const literalIp = parseIPv4(host) !== null || parseIPv6(host) !== null ? host : null;
  if (literalIp && !policy.isAllowed(literalIp)) {
    throw new Refusal(`${literalIp} is not a public address`, "address");
  }
  url.hash = "";
  return { url, host, port, literalIp };
}

/** Hosts that are refused before any network call, with the reason the agent should relay. */
const REFUSED_HOSTS: { match: (host: string) => boolean; message: string }[] = [
  {
    match: (h) => h === "reddit.com" || h.endsWith(".reddit.com") || h === "redd.it" || h.endsWith(".redd.it"),
    message:
      "Reddit isn't readable by agents (API closed to new apps, robots Disallow: /, UA §7). Ask the user to paste the thread.",
  },
];

/** Throws a Refusal for a host that is refused by policy. */
export function checkHostPolicy(target: Target): void {
  for (const rule of REFUSED_HOSTS) {
    if (rule.match(target.host)) throw new Refusal(rule.message, "reddit");
  }
}
