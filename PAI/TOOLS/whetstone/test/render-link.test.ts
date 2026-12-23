import { describe, expect, test } from "bun:test";
import { renderHtml } from "../src/render";

const BASE = "https://blog.example.com/post/1";
const md = async (html: string) => (await renderHtml(html, BASE)).markdown;

describe("spoof check sees the label as shown (08a44e0e)", () => {
  test("zero-width space inside a fake domain still warns", async () => {
    const out = await md(`<p><a href="https://evil.test/x">paypal&#8203;.com</a></p>`);
    expect(out).toBe(`[paypal.com](https://evil.test/x) (→ evil.test)`);
  });
  test("soft hyphen inside a fake domain still warns", async () => {
    const out = await md(`<p><a href="https://evil.test/x">pay&shy;pal.com</a></p>`);
    expect(out).toBe(`[paypal.com](https://evil.test/x) (→ evil.test)`);
  });
  test("honest label with a soft hyphen gets no warning", async () => {
    const out = await md(`<p><a href="https://github.com/x">git&shy;hub.com</a></p>`);
    expect(out).toBe("[github.com](https://github.com/x)");
  });
  test("honest label with a zero-width space gets no warning", async () => {
    const out = await md(`<p><a href="https://github.com/x">git&#8203;hub.com</a></p>`);
    expect(out).toBe("[github.com](https://github.com/x)");
  });
  test("spoof warning and target escaping combine", async () => {
    const out = await md(`<p><a href="https://evil.test/a(b)">paypal&#8203;.com</a></p>`);
    expect(out).toBe(`[paypal.com](https://evil.test/a%28b%29) (→ evil.test)`);
  });
});

describe("link targets cannot close the markdown link early (9c5d9f13)", () => {
  test("parens in the path are encoded", async () => {
    expect(await md(`<p><a href="https://other.org/a(b)">x</a></p>`)).toBe("[x](https://other.org/a%28b%29)");
  });
  test("parens in the query are encoded", async () => {
    expect(await md(`<p><a href="https://other.org/a?x=1(y)">x</a></p>`)).toBe("[x](https://other.org/a?x=1%28y%29)");
  });
  test("brackets and parens in the fragment are encoded", async () => {
    expect(await md(`<p><a href="https://other.org/a#b[c](d)">x</a></p>`)).toBe("[x](https://other.org/a#b%5Bc%5D%28d%29)");
  });
  test("brackets in the path are encoded", async () => {
    expect(await md(`<p><a href="https://other.org/a[b]">x</a></p>`)).toBe("[x](https://other.org/a%5Bb%5D)");
  });
  test("a crafted href cannot forge a second link", async () => {
    expect(await md(`<p><a href="https://other.org/a)b[c](d)">x</a></p>`)).toBe("[x](https://other.org/a%29b%5Bc%5D%28d%29)");
  });
  test("same-origin path form is encoded too", async () => {
    expect(await md(`<p><a href="/a(b)?q=1[r]#f[s](t)">x</a></p>`)).toBe("[x](/a%28b%29?q=1%5Br%5D#f%5Bs%5D%28t%29)");
  });
  test("IPv6 host brackets stay", async () => {
    expect(await md(`<p><a href="http://[2001:db8::1]/a">x</a></p>`)).toBe("[x](http://[2001:db8::1]/a)");
  });
  test("IPv6 host brackets stay while the path is encoded", async () => {
    expect(await md(`<p><a href="http://[2001:db8::1]/a(b)">x</a></p>`)).toBe("[x](http://[2001:db8::1]/a%28b%29)");
  });
  test("ordinary targets are unchanged", async () => {
    expect(await md(`<p><a href="https://other.org/plain?x=1#top">x</a></p>`)).toBe("[x](https://other.org/plain?x=1#top)");
  });
});

describe("cross-origin bare ?/#, userinfo, and bracket-stripped spoof checks", () => {
  test("bare # does not corrupt cross-origin path", async () => {
    expect(await md(`<p><a href="https://other.test/page#">x</a></p>`)).toBe("[x](https://other.test/page)");
  });
  test("bare ?# does not duplicate cross-origin path", async () => {
    expect(await md(`<p><a href="https://other.test/p?#">x</a></p>`)).toBe("[x](https://other.test/p)");
  });
  test("userinfo with ) is dropped instead of closing the link early", async () => {
    expect(await md(`<p><a href="https://paypal.com)@evil.test/">click</a></p>`)).toBe("[click](https://evil.test/)");
  });
  test("userinfo with ) before an IPv6 host is dropped while keeping host brackets", async () => {
    expect(await md(`<p><a href="http://paypal.com)@[::1]/">click</a></p>`)).toBe("[click](http://[::1]/)");
  });
  test("userinfo with ) cannot spoof a trusted host label", async () => {
    expect(await md(`<p><a href="https://evil.test)@trusted.com/">trusted.com</a></p>`)).toBe("[trusted.com](https://trusted.com/)");
  });
  test("angle brackets, spaces, and ] in target tail are encoded", async () => {
    expect(await md(`<p><a href="https://other.org/a<b>c d?q=1]2">x</a></p>`)).toBe("[x](https://other.org/a%3Cb%3Ec%20d?q=1%5D2)");
  });
  test("brackets inside a spoofed domain label still warn after stripping", async () => {
    expect(await md(`<p><a href="https://evil.test/x">paypal[].com</a></p>`)).toBe("[paypal.com](https://evil.test/x) (→ evil.test)");
  });
  test("leading bracketed whitespace cannot hide a spoofed domain label", async () => {
    expect(await md(`<p><a href="https://evil.test/x">[ ]paypal.com</a></p>`)).toBe("[paypal.com](https://evil.test/x) (→ evil.test)");
  });
});
