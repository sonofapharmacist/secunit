import { describe, expect, test } from "bun:test";
import { checkHostPolicy, parseTarget, Refusal } from "../src/target";

function refusal(fn: () => unknown): Refusal {
  try {
    fn();
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
  throw new Error("expected a Refusal");
}

describe("parseTarget refuses non-public literal addresses in every spelling", () => {
  const cases = [
    "http://127.0.0.1/", "http://[::1]/", "http://10.0.0.1/", "http://192.168.1.1/",
    "http://100.100.100.100/", "http://169.254.169.254/latest/meta-data/",
    "http://167772161/", // decimal 10.0.0.1
    "http://012.0.0.1/", // octal 10.0.0.1
    "http://0xa.0.0.1/", // hex
    "http://0x7f000001/", // hex 127.0.0.1
    "http://10.1/", // short form 10.0.0.1
    "http://127.1/",
    "http://[::ffff:10.0.0.1]/", "http://[::ffff:7f00:1]/",
    "http://[64:ff9b::a00:1]/", // NAT64 of 10.0.0.1
    "http://0/", // 0.0.0.0
  ];
  for (const url of cases) test(url, () => expect(refusal(() => parseTarget(url)).code).toBe("address"));
});

describe("parseTarget other refusals", () => {
  test("file scheme", () => expect(refusal(() => parseTarget("file:///etc/passwd")).code).toBe("scheme"));
  test("gopher scheme", () => expect(refusal(() => parseTarget("gopher://example.com/")).code).toBe("scheme"));
  test("ftp scheme", () => expect(refusal(() => parseTarget("ftp://example.com/")).code).toBe("scheme"));
  test("credentials", () => expect(refusal(() => parseTarget("https://user:pw@example.com/")).code).toBe("url"));
  test("port 22", () => expect(refusal(() => parseTarget("http://example.com:22/")).code).toBe("port"));
  test("port 8080", () => expect(refusal(() => parseTarget("http://example.com:8080/")).code).toBe("port"));
  test("garbage", () => expect(refusal(() => parseTarget("not a url")).code).toBe("url"));
});

describe("parseTarget accepts", () => {
  test("https default port", () => {
    const t = parseTarget("https://Example.com/a?b=1#frag");
    expect(t.host).toBe("example.com");
    expect(t.port).toBe(443);
    expect(t.url.hash).toBe("");
    expect(t.literalIp).toBeNull();
  });
  test("explicit :443", () => expect(parseTarget("https://example.com:443/").port).toBe(443));
  test("public IPv4 literal", () => expect(parseTarget("http://1.1.1.1/").literalIp).toBe("1.1.1.1"));
  test("public IPv6 literal", () => expect(parseTarget("http://[2606:4700:4700::1111]/").literalIp).toBe("2606:4700:4700::1111"));
});

describe("trailing dots are stripped in linear time (fb1cd3ca)", () => {
  test("only trailing dots go", () => {
    expect(parseTarget("https://example.com../").host).toBe("example.com");
    expect(parseTarget("https://a..example.com/").host).toBe("a..example.com");
  });
  test("a host of only dots has no host", () => {
    expect(refusal(() => parseTarget("https://.../")).code).toBe("url");
  });
  test("a long inner run of dots does not stall", () => {
    const start = performance.now();
    parseTarget(`https://a${".".repeat(200_000)}b.com/`);
    expect(performance.now() - start).toBeLessThan(1000); // the regex took 16 s
  });
});

describe("checkHostPolicy refuses Reddit (ISC-4)", () => {
  const reddit = [
    "https://www.reddit.com/r/programming/", "https://reddit.com/", "https://old.reddit.com/r/x/comments/abc/",
    "https://new.reddit.com/", "https://redd.it/abc123", "https://i.redd.it/x.png", "https://WWW.REDDIT.COM/",
    // Fully-qualified spelling (trailing dot) must refuse exactly like the bare spelling.
    "https://www.reddit.com./r/x", "https://reddit.com./", "https://redd.it./abc",
    "https://old.reddit.com./r/x/comments/abc/", "https://WWW.REDDIT.COM./", "https://i.redd.it./x.png",
    "https://reddit.com.:443/", "https://reddit.com../",
  ];
  for (const url of reddit) {
    test(url, () => {
      const r = refusal(() => checkHostPolicy(parseTarget(url)));
      expect(r.code).toBe("reddit");
      expect(r.message).toContain("paste");
    });
  }
  const notReddit = [
    "https://notreddit.com/", "https://reddit.com.evil.example/", "https://example.com/reddit.com",
    "https://notreddit.com./", "https://reddit.com.evil.example./", "https://example.com./",
  ];
  for (const url of notReddit) test(`not refused: ${url}`, () => expect(() => checkHostPolicy(parseTarget(url))).not.toThrow());
});
