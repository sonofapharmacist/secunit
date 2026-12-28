/** Regressions from the 2026-12-28 pass over the review queue; each describe names its finding. */
import { describe, expect, test } from "bun:test";
import { join } from "path";
import { decodeEntities } from "../src/entities";
import { safeFetch } from "../src/fetch";
import { renderHtml } from "../src/render";
import { evaluate, parseRobots, robotsChecker } from "../src/robots";
import { parseTarget } from "../src/target";

const md = async (html: string, base = "https://blog.example.com/") => (await renderHtml(html, base)).markdown;

describe("c9791d67: entity spellings browsers accept can't un-hide a style", () => {
  for (const css of ["display&#00000058;none", "display:&Tab;none", "display:&NewLine;none", "display&#x0000000003a;none", "clip:rect&lpar;0,0,0,0&rpar;"]) {
    test(css, async () => expect(await md(`<p style="${css}">SECRET</p><p>shown</p>`)).toBe("shown"));
  }
  test("an absurdly long reference is U+FFFD, not a crash", () => expect(decodeEntities(`&#${"9".repeat(5000)};`)).toBe("\uFFFD"));
});

describe("9563ef71: a row or cell start tag closes a cell with inline elements still open", () => {
  test("rows stay rows", async () => expect(await md("<table><tr><td><b>r1<tr><td>r2<tr><td>r3</table>")).toBe("| r1\n| r2\n| r3"));
  test("cells stay cells", async () => expect(await md("<table><tr><td><p><a href=/x>a<td>b</table>")).toContain("| b"));
  test("a nested table can't close the outer cell", async () => expect(await md("<table><tr><td hidden>x<table><tr><td>y</table>z</table>")).toBe(""));
  test("outside a table the tags are ignored, so hidden text stays hidden", async () => expect(await md("<div hidden>x<tr>a</tr>b<div>c<tr>d</div>e")).toBe(""));
  test("a hidden element left open in the cell stays hidden", async () => expect(await md("<table><tr><td>a<b hidden>x</table>")).not.toContain("x"));
});

describe("64a16f6a, b0e6bf29: hostile nesting", () => {
  test("50,000 unclosed <div>s render", async () => expect(await md("<div>".repeat(50_000) + "deep")).toBe("deep"));
  test("deeper than the cap: text keeps its order and spacing, hidden stays hidden", async () => {
    expect(await md(`${"<div>".repeat(600)}one<div>two</div><div hidden>SECRET</div><br>three`)).toBe("one two\nthree");
  });
  test("40,000 unclosed <a>s stay well under a second", async () => {
    const t = performance.now();
    await md("<a>".repeat(40_000));
    expect(performance.now() - t).toBeLessThan(1000);
  });
});

describe("8ecb82de, 2a6ab2a7: links that hide where they go", () => {
  test("a same-origin path starting with // keeps its origin", async () =>
    expect(await md('<a href="https://blog.example.com//evil.test/login">log in</a>')).toBe("[log in](https://blog.example.com//evil.test/login)"));
  test("an ordinary same-origin link stays short", async () => expect(await md('<a href="/a">a</a>')).toBe("[a](/a)"));
  for (const ref of ["&#847;", "&#65039;", "&#x115F;"]) {
    test(`invisible ${ref} inside a claimed domain`, async () => expect(await md(`<a href="https://evil.test/">paypal${ref}.com</a>`)).toContain("(→ evil.test)"));
  }
});

describe("394d1632: percent-encoded unreserved characters match", () => {
  const groups = parseRobots("User-agent: ClaudeBot\nDisallow: /private\nDisallow: /a%7Eb");
  test("in the path", () => expect(evaluate(groups, "/%70rivate/x").allowed).toBe(false));
  test("in the rule", () => expect(evaluate(groups, "/a~b").allowed).toBe(false));
  test("an encoded slash is still not a slash", () => expect(evaluate(parseRobots("User-agent: ClaudeBot\nDisallow: /a/b"), "/a%2Fb").allowed).toBe(true));
});

describe("answers without a usable body or type (local server)", () => {
  // Straight to a loopback server: the address policy is stubbed, everything else is the real fetch path.
  const serve = (reply: (path: string) => string) => Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: { data(socket, data) { socket.write(reply(new TextDecoder().decode(data).split(" ")[1]!)); socket.end(); } },
  });
  const options = (port: number) => ({ resolver: async () => ["127.0.0.1"], isAllowed: () => true, allowedPorts: new Set([port]) });

  test("485a89b9: a 302 with no Location is a failed fetch", async () => {
    const server = serve(() => "HTTP/1.1 302 Found\r\ncontent-length: 0\r\n\r\n");
    try { await expect(safeFetch(`http://site.test:${server.port}/`, options(server.port))).rejects.toThrow("HTTP 302"); }
    finally { server.stop(true); }
  });
  const robots = async (reply: string) => {
    const server = serve(() => reply);
    const checker = robotsChecker(options(server.port));
    try {
      const refused = await checker.check(parseTarget(`http://site.test:${server.port}/x`, { isAllowed: () => true, allowedPorts: new Set([server.port]) })).then(() => false, () => true);
      return refused ? "refused" : checker.verdict();
    } finally { server.stop(true); }
  };
  test("1c1b83b9: an untyped robots.txt is honored", async () => expect(await robots("HTTP/1.1 200 OK\r\n\r\nUser-agent: ClaudeBot\nDisallow: /\n")).toBe("refused"));
  test("an untyped HTML page is not a robots.txt", async () => expect(await robots("HTTP/1.1 200 OK\r\n\r\n<html>User-agent: ClaudeBot\nDisallow: /\n")).toBe("unavailable"));
  test("a typed HTML page is not a robots.txt", async () => expect(await robots("HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\nUser-agent: ClaudeBot\nDisallow: /\n")).toBe("unavailable"));
});

describe("install-jail.sh", async () => {
  const lines = (await Bun.file(join(import.meta.dir, "..", "scripts", "install-jail.sh")).text()).split("\n");
  const at = (needle: string) => lines.findIndex((l) => !l.trimStart().startsWith("#") && l.includes(needle));
  test("03789150: --remove runs before any prerequisite check", () => {
    expect(at("== --remove")).toBeGreaterThan(0);
    expect(at("== --remove")).toBeLessThan(at("missing $bin"));
    expect(at("== --remove")).toBeLessThan(at("can't find bun"));
  });
  test("ba46276a: --remove deletes the user", () => expect(at("userdel whetstone")).toBeLessThan(at("missing $bin")));
  test("9550105c: the unit reloads with nftables.service", () => {
    for (const l of ["After=nftables.service", "PartOf=nftables.service", "ReloadPropagatedFrom=nftables.service"]) expect(at(l)).toBeGreaterThan(0);
  });
  test("eeae823b: the host's own addresses are rejected, after DNS is allowed", () => {
    expect(at("fib daddr type local")).toBeGreaterThan(at("udp dport 53 accept"));
  });
});
