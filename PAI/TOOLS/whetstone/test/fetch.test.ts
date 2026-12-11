import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { isPublicAddress } from "../src/address";
import { curlArgv, CURL_BIN, FetchError, safeFetch, type FetchOptions } from "../src/fetch";
import { parseTarget, Refusal } from "../src/target";

let server: ReturnType<typeof Bun.serve>;
let base: string;
let opts: FetchOptions;
let proxyHits = 0;
let proxy: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const html = (body: string) => new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
      const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
      switch (path) {
        case "/ok": return html("<p>hello fixture</p>");
        case "/json": return new Response('{"a":1}', { headers: { "content-type": "application/json" } });
        case "/redirect-relative": return redirect("/ok");
        case "/redirect-chain-1": return redirect("/redirect-chain-2");
        case "/redirect-chain-2": return redirect(`http://fixture.test:${server.port}/ok`);
        case "/redirect-private": return redirect("http://10.0.0.1/");
        case "/redirect-private-name": return redirect(`http://private.test:${server.port}/ok`);
        case "/redirect-decimal": return redirect("http://167772161/");
        case "/redirect-reddit": return redirect("https://www.reddit.com/r/programming/");
        case "/redirect-port": return redirect("http://fixture.test:22/");
        case "/redirect-file": return redirect("file:///etc/passwd");
        case "/redirect-loop": return redirect("/redirect-loop");
        case "/image": return new Response(new Uint8Array(5000), { headers: { "content-type": "image/png" } });
        case "/pdf": return new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
        case "/big": return html("x".repeat(3 << 20));
        case "/404": return new Response("nope", { status: 404 });
        case "/slow":
          return new Response(
            new ReadableStream({
              async pull(controller) {
                await Bun.sleep(1000);
                controller.enqueue(new TextEncoder().encode("."));
              },
            }),
            { headers: { "content-type": "text/plain" } },
          );
        default: return new Response("not found", { status: 404 });
      }
    },
  });
  // A proxy that counts hits: if curl ever honors *_PROXY, this number moves.
  proxy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { proxyHits++; return new Response("proxied", { headers: { "content-type": "text/html" } }); } });
  base = `http://fixture.test:${server.port}`;
  const hosts: Record<string, string[]> = { "fixture.test": ["127.0.0.1"], "private.test": ["10.0.0.5"] };
  opts = {
    resolver: async (host) => hosts[host] ?? [],
    isAllowed: (ip) => ip === "127.0.0.1" || isPublicAddress(ip),
    allowedPorts: new Set([80, 443, server.port!]),
  };
});

afterAll(() => {
  server.stop(true);
  proxy.stop(true);
});

async function refused(url: string, extra: FetchOptions = {}): Promise<Refusal> {
  try {
    await safeFetch(url, { ...opts, ...extra });
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
  throw new Error("expected a Refusal");
}

describe("safeFetch happy path", () => {
  test("fetches text/html", async () => {
    const r = await safeFetch(`${base}/ok`, opts);
    expect(r.status).toBe(200);
    expect(r.contentType).toBe("text/html");
    expect(new TextDecoder().decode(r.body)).toBe("<p>hello fixture</p>");
    expect(r.ip).toBe("127.0.0.1");
    expect(r.truncated).toBe(false);
  });
  test("fetches json", async () => expect((await safeFetch(`${base}/json`, opts)).contentType).toBe("application/json"));
  test("follows a relative redirect itself", async () => {
    const r = await safeFetch(`${base}/redirect-relative`, opts);
    expect(r.finalUrl).toBe(`${base}/ok`);
    expect(r.hops).toBe(1);
  });
  test("follows a two-hop chain", async () => expect((await safeFetch(`${base}/redirect-chain-1`, opts)).hops).toBe(2));
});

describe("safeFetch refuses at every redirect hop (ISC-17, ISC-18)", () => {
  test("redirect to a private literal", async () => expect((await refused(`${base}/redirect-private`)).code).toBe("address"));
  test("redirect to a name that resolves private", async () => expect((await refused(`${base}/redirect-private-name`)).code).toBe("address"));
  test("redirect to a decimal-encoded private IP", async () => expect((await refused(`${base}/redirect-decimal`)).code).toBe("address"));
  test("redirect to Reddit", async () => expect((await refused(`${base}/redirect-reddit`)).code).toBe("reddit"));
  test("redirect to port 22", async () => expect((await refused(`${base}/redirect-port`)).code).toBe("port"));
  test("redirect to file://", async () => expect((await refused(`${base}/redirect-file`)).code).toBe("scheme"));
  test("name that resolves private, direct", async () => expect((await refused(`http://private.test:${server.port}/ok`)).code).toBe("address"));
  test("unresolvable name", async () => expect((await refused("http://nowhere.test/")).code).toBe("dns"));
  test("redirect loop stops", async () => {
    await expect(safeFetch(`${base}/redirect-loop`, opts)).rejects.toThrow("too many redirects");
  });
});

describe("safeFetch content and size limits (ISC-21, ISC-22)", () => {
  test("image refused from headers", async () => expect((await refused(`${base}/image`)).detail).toBe("image/png"));
  test("pdf refused", async () => expect((await refused(`${base}/pdf`)).detail).toBe("application/pdf"));
  test("body capped at maxBytes", async () => {
    const r = await safeFetch(`${base}/big`, { ...opts, maxBytes: 100_000 });
    expect(r.body.length).toBe(100_000);
    expect(r.truncated).toBe(true);
  });
  test("whole-fetch deadline on a slow drip", async () => {
    const start = Date.now();
    await expect(safeFetch(`${base}/slow`, { ...opts, deadlineMs: 2_500 })).rejects.toBeInstanceOf(FetchError);
    expect(Date.now() - start).toBeLessThan(5_000);
  }, 10_000);
  test("HTTP 404 is an error", async () => expect(safeFetch(`${base}/404`, opts)).rejects.toThrow("HTTP 404"));
});

describe("curl environment and argv (ISC-11, ISC-19)", () => {
  test("proxy env vars in our process don't reach curl", async () => {
    const saved = { ...process.env };
    const p = `http://127.0.0.1:${proxy.port}`;
    Object.assign(process.env, { HTTP_PROXY: p, HTTPS_PROXY: p, ALL_PROXY: p, http_proxy: p, https_proxy: p, all_proxy: p });
    try {
      const r = await safeFetch(`${base}/ok`, opts);
      expect(new TextDecoder().decode(r.body)).toBe("<p>hello fixture</p>");
      expect(proxyHits).toBe(0);
    } finally {
      for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
  test("argv pins, disables redirects, limits protocols, ignores curlrc", () => {
    const argv = curlArgv(CURL_BIN, parseTarget("https://example.com/a"), "93.184.215.14", 30_000);
    expect(argv[1]).toBe("-q");
    const pairs = (flag: string) => argv[argv.indexOf(flag) + 1];
    expect(pairs("--connect-to")).toBe("::93.184.215.14:443");
    expect(pairs("--max-redirs")).toBe("0");
    expect(pairs("--proto")).toBe("=http,https");
    expect(pairs("--proto-redir")).toBe("=http,https");
    expect(pairs("--noproxy")).toBe("*");
    expect(pairs("--impersonate")).toBe("safari270");
    expect(argv).toContain("--compressed");
    expect(argv).not.toContain("-L");
    expect(argv).not.toContain("--location");
    expect(argv.at(-2)).toBe("--");
    expect(argv.at(-1)).toBe("https://example.com/a");
  });
  test("IPv6 pin is bracketed", () => {
    const argv = curlArgv(CURL_BIN, parseTarget("https://example.com/"), "2606:4700::1", 30_000);
    expect(argv[argv.indexOf("--connect-to") + 1]).toBe("::[2606:4700::1]:443");
  });
});
