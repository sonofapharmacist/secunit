import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isPublicAddress } from "../src/address";
import { run } from "../src/cli";
import { safeFetch, type FetchOptions } from "../src/fetch";
import { evaluate, parseRobots, robotsChecker } from "../src/robots";
import { Refusal } from "../src/target";

describe("parse and evaluate (RFC 9309, AI groups only)", () => {
  const check = (txt: string, path: string) => evaluate(parseRobots(txt), path).allowed;

  test("a * group alone is ignored", () => expect(check("User-agent: *\nDisallow: /", "/x")).toBe(true));
  test("ClaudeBot disallow refuses", () => expect(check("User-agent: ClaudeBot\nDisallow: /", "/x")).toBe(false));
  test("Claude-User is checked before ClaudeBot", () => {
    expect(check("User-agent: ClaudeBot\nDisallow: /\n\nUser-agent: Claude-User\nAllow: /", "/x")).toBe(true);
  });
  test("agent match is case-insensitive and ignores the version", () => expect(check("User-agent: claudebot/1.0\nDisallow: /a", "/a/b")).toBe(false));
  test("longest match wins", () => expect(check("User-agent: ClaudeBot\nDisallow: /a\nAllow: /a/public", "/a/public/x")).toBe(true));
  test("allow wins a tie", () => expect(check("User-agent: ClaudeBot\nDisallow: /a\nAllow: /a", "/a")).toBe(true));
  test("* wildcard", () => expect(check("User-agent: ClaudeBot\nDisallow: /*.pdf", "/docs/x.pdf")).toBe(false));
  test("$ anchors the end", () => {
    expect(check("User-agent: ClaudeBot\nDisallow: /*.pdf$", "/docs/x.pdf?x=1")).toBe(true);
    expect(check("User-agent: ClaudeBot\nDisallow: /*.pdf$", "/docs/x.pdf")).toBe(false);
  });
  test("query is part of the path", () => expect(check("User-agent: ClaudeBot\nDisallow: /search?q=", "/search?q=x")).toBe(false));
  test("empty Disallow allows", () => expect(check("User-agent: ClaudeBot\nDisallow:", "/x")).toBe(true));
  test("grouped user-agent lines share rules", () => {
    expect(check("User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /", "/x")).toBe(false);
  });
  test("comments and sitemaps don't break a group", () => {
    expect(check("User-agent: ClaudeBot # us\nSitemap: https://x/s.xml\nDisallow: /p # private", "/p")).toBe(false);
  });
  test("/robots.txt itself is always allowed", () => expect(check("User-agent: ClaudeBot\nDisallow: /", "/robots.txt")).toBe(true));
  test("garbage parses to nothing", () => expect(check("<html><body>hi</body></html>", "/x")).toBe(true));
  test("percent-encoding case is normalized", () => expect(check("User-agent: ClaudeBot\nDisallow: /%e2%82%ac", "/%E2%82%AC")).toBe(false));
  test("non-ASCII patterns are encoded before matching", () => expect(check("User-agent: ClaudeBot\nDisallow: /€", "/%E2%82%AC")).toBe(false));
});

let server: ReturnType<typeof Bun.serve>;
let opts: FetchOptions;
const robotsHits = new Map<string, number>();

const ROBOTS: Record<string, () => Response | Promise<Response>> = {
  "ai-block.test": () => new Response("User-agent: ClaudeBot\nDisallow: /private\n", { headers: { "content-type": "text/plain" } }),
  "star-block.test": () => new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } }),
  "r404.test": () => new Response("nope", { status: 404 }),
  "r500.test": () => new Response("down", { status: 503 }),
  "rhtml.test": () => new Response("<html><body>User-agent: ClaudeBot<br>Disallow: /</body></html>", { headers: { "content-type": "text/html" } }),
  "rslow.test": async () => {
    await Bun.sleep(3000);
    return new Response("User-agent: ClaudeBot\nDisallow: /", { headers: { "content-type": "text/plain" } });
  },
  "redirector.test": () => new Response("", { headers: { "content-type": "text/plain" } }),
};

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const host = url.hostname;
      if (url.pathname === "/robots.txt") {
        robotsHits.set(host, (robotsHits.get(host) ?? 0) + 1);
        return (ROBOTS[host] ?? (() => new Response("", { status: 404 })))();
      }
      if (host === "redirector.test") return new Response(null, { status: 302, headers: { location: `http://ai-block.test:${server.port}/private/x` } });
      return new Response(`<p>page on ${host}</p>`, { headers: { "content-type": "text/html" } });
    },
  });
  opts = {
    resolver: async (host) => (host.endsWith(".test") ? ["127.0.0.1"] : []),
    isAllowed: (ip) => ip === "127.0.0.1" || isPublicAddress(ip),
    allowedPorts: new Set([80, 443, server.port!]),
    deadlineMs: 2000,
  };
});
afterAll(() => server.stop(true));

const at = (host: string, path: string) => `http://${host}:${server.port}${path}`;

async function fetchWithRobots(url: string) {
  const robots = robotsChecker(opts);
  const result = await safeFetch(url, { ...opts, checkHop: robots.check });
  return { result, verdict: robots.verdict() };
}

describe("robots through the fetch path (ISC-11, ISC-12, ISC-13)", () => {
  test("AI-group disallow refuses before the page is fetched", async () => {
    const error = await fetchWithRobots(at("ai-block.test", "/private/x")).catch((e) => e);
    expect(error).toBeInstanceOf(Refusal);
    expect((error as Refusal).code).toBe("robots");
    expect((error as Error).message).toBe("site opts out of AI agents (User-agent: claudebot)");
    expect((error as Refusal).detail).toBe("Disallow: /private");
  });
  test("an allowed path on the same site reads, verdict allowed", async () => {
    const { verdict } = await fetchWithRobots(at("ai-block.test", "/public"));
    expect(verdict).toBe("allowed");
  });
  test("a * disallow alone proceeds", async () => expect((await fetchWithRobots(at("star-block.test", "/x"))).verdict).toBe("allowed"));
  for (const host of ["r404.test", "r500.test", "rhtml.test", "rslow.test"]) {
    test(`${host}: proceeds with robots unavailable`, async () => {
      const { result, verdict } = await fetchWithRobots(at(host, "/x"));
      expect(result.status).toBe(200);
      expect(verdict).toBe("unavailable");
    });
  }
  test("each hop is checked: a redirect into a disallowed path is refused", async () => {
    const error = await fetchWithRobots(at("redirector.test", "/go")).catch((e) => e);
    expect((error as Refusal).code).toBe("robots");
  });
  test("robots.txt is fetched once per origin per run", async () => {
    robotsHits.delete("star-block.test");
    const robots = robotsChecker(opts);
    for (const path of ["/a", "/b", "/c"]) await safeFetch(at("star-block.test", path), { ...opts, checkHop: robots.check });
    expect(robotsHits.get("star-block.test")).toBe(1);
  });
  test("a new run starts with an empty cache", async () => {
    robotsHits.delete("star-block.test");
    await fetchWithRobots(at("star-block.test", "/a"));
    await fetchWithRobots(at("star-block.test", "/a"));
    expect(robotsHits.get("star-block.test")).toBe(2);
  });
});

describe("CLI provenance carries the robots verdict", () => {
  test("allowed", async () => {
    const r = await run(["fetch", at("star-block.test", "/x")], { fetchOptions: opts });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("robots: allowed");
  });
  test("unavailable", async () => expect((await run(["fetch", at("r404.test", "/x")], { fetchOptions: opts })).stdout).toContain("robots: unavailable"));
  test("refused → exit 3", async () => {
    const r = await run(["fetch", at("ai-block.test", "/private/1")], { fetchOptions: opts });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain("opts out of AI agents");
  });
});
