/**
 * curlArgv must pass --globoff before the URL: WHATWG URL parsing leaves `[]` (and `{}` in queries)
 * unencoded, so without it curl would glob-expand the URL *after* the policy and robots checks ran
 * on the unexpanded form (e.g. `/priv[a-a]te` passing `Disallow: /private` but requesting `/private`).
 */
import { describe, expect, test } from "bun:test";
import { curlArgv, IMPERSONATE } from "../src/fetch";
import { ALLOWED_PORTS, parseTarget } from "../src/target";

const BIN = "/opt/curl-impersonate/curl-impersonate";
// Permissive policy: these tests exercise argv construction, not the address check.
const POLICY = { isAllowed: () => true, allowedPorts: ALLOWED_PORTS };

function build(raw: string, ip: string, headersOnStdin = false) {
  const target = parseTarget(raw, POLICY);
  const argv = curlArgv(BIN, target, ip, 15_000, headersOnStdin);
  return { target, argv };
}

/** Invariants that must hold for every argv curlArgv returns. */
function assertGloboff(argv: string[], href: string) {
  expect(argv[1]).toBe("-q");
  expect(argv[argv.length - 2]).toBe("--");
  expect(argv[argv.length - 1]).toBe(href);
  const globoff = argv.indexOf("--globoff");
  const sep = argv.indexOf("--");
  expect(globoff).toBeGreaterThan(1); // present, and not the binary or -q slot
  expect(sep).toBeGreaterThan(globoff); // strictly before the -- separator
}

describe("curlArgv --globoff", () => {
  test("path glob characters are not expanded by curl", () => {
    const { target, argv } = build("https://example.com/priv[a-a]te", "93.184.216.34");
    // Sanity: WHATWG URL leaves the brackets in the href, which is what curl would glob without --globoff.
    expect(target.url.href).toBe("https://example.com/priv[a-a]te");
    assertGloboff(argv, target.url.href);
    expect(argv).not.toContain("-H");
  });

  test("query glob characters with headers on stdin", () => {
    const { target, argv } = build("https://example.com/search?n=[1-5]", "93.184.216.34", true);
    expect(target.url.href).toBe("https://example.com/search?n=[1-5]");
    assertGloboff(argv, target.url.href);
    const h = argv.indexOf("-H");
    expect(h).toBeGreaterThan(-1);
    expect(argv[h + 1]).toBe("@-");
    expect(h).toBeLessThan(argv.indexOf("--globoff"));
  });

  test("IPv6 pin keeps the bracketed --connect-to and globoff ordering", () => {
    const { target, argv } = build("https://[2001:db8::1]/a[b]", "2001:db8::1");
    expect(target.literalIp).toBe("2001:db8::1");
    expect(argv[argv.indexOf("--connect-to") + 1]).toBe("::[2001:db8::1]:443");
    assertGloboff(argv, target.url.href);
  });

  test("full argv is unchanged except for --globoff", () => {
    const { target, argv } = build("https://example.com/priv[a-a]te", "93.184.216.34");
    expect(argv).toEqual([
      BIN,
      "-q",
      "--impersonate", IMPERSONATE,
      "--compressed",
      "-sS",
      "-i",
      "--proto", "=http,https",
      "--proto-redir", "=http,https",
      "--max-redirs", "0",
      "--noproxy", "*",
      "--connect-to", "::93.184.216.34:443",
      "--connect-timeout", "10",
      "--max-time", "15",
      "--globoff",
      "--",
      target.url.href,
    ]);
  });
});
