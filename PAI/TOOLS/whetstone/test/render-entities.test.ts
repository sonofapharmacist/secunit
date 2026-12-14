import { describe, expect, test } from "bun:test";
import { decodeEntities } from "../src/entities";
import { isHiddenStyle, renderHtml } from "../src/render";

const BASE = "https://blog.example.com/post/1";
const md = async (html: string) => (await renderHtml(html, BASE)).markdown;

describe("inline styles written with character references are decoded before hiding checks (5b0caac0)", () => {
  test("numeric reference for the colon hides the element", async () => {
    expect(await md('<p>visible</p><div style="display&#58;none">SECRET</div>')).toBe("visible");
  });
  test("named &colon; reference hides the element", async () => {
    expect(await md('<p>visible</p><div style="display&colon;none">SECRET</div>')).toBe("visible");
  });
  test("numeric reference for the semicolon separator still hides the element", async () => {
    expect(await md('<p>visible</p><div style="color:red&#59;display:none">SECRET</div>')).toBe("visible");
  });
  test("decodeEntities + isHiddenStyle agree on entity-encoded hiding", () => {
    for (const s of ["display&#58;none", "display&colon;none", "color:red&semi;visibility:hidden", "opacity&#58;0", "display&#x3a;none"])
      expect([s, isHiddenStyle(decodeEntities(s))]).toEqual([s, true]);
  });
  test("ordinary styles with entities stay visible", async () => {
    expect(await md('<p>visible</p><div style="color:red&semi;display:block">SHOWN</div>')).toContain("SHOWN");
    expect(await md('<p>visible</p><div style="font-size&#58;14px">SHOWN</div>')).toContain("SHOWN");
  });
  test("ordinary decoded styles are not hidden", () => {
    for (const s of ["color:red;display:block", "font-size:14px", "color:red; opacity:0.5"])
      expect([s, isHiddenStyle(decodeEntities(s))]).toEqual([s, false]);
  });
});

describe("character references that name Object.prototype members stay as written (69a6c68c)", () => {
  test("prototype names with semicolon are not decoded", () => {
    for (const name of ["constructor", "toString", "hasOwnProperty", "prototype", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"])
      expect(decodeEntities(`&${name};`)).toBe(`&${name};`);
  });
  test("prototype names without semicolon are not decoded", () => {
    expect(decodeEntities("a&constructor b")).toBe("a&constructor b");
  });
  test("function source can't leak into rendered text", async () => {
    const out = await md("<p>x &constructor; y &toString; z</p>");
    expect(out).toContain("&constructor;");
    expect(out).toContain("&toString;");
    expect(out).not.toContain("function");
  });
});

describe("colon and semi are named references", () => {
  test("decode to : and ;", () => expect(decodeEntities("a&colon;b&semi;c")).toBe("a:b;c"));
  test("existing references still decode", () => expect(decodeEntities("&amp;&lt;&mdash;&#8594;")).toBe("&<—→"));
  test("&nbsp; stays a non-breaking space, with or without its semicolon", () => {
    expect(decodeEntities("a&nbsp;b")).toBe("a\u00a0b");
    expect(decodeEntities("a&nbsp b")).toBe("a\u00a0 b");
  });
  test("unknown names still stay as written", () => expect(decodeEntities("&notarealentity;")).toBe("&notarealentity;"));
});
