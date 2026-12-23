import { describe, expect, test } from "bun:test";
import { isHiddenStyle, renderHtml } from "../src/render";

const render = (html: string) => renderHtml(html, "https://blog.example.com/post/1");

describe("hiding styles disguised with CSS comments and escapes", () => {
  for (const style of [
    "display:/**/none",
    "display/* x */:none",
    "/* a */display:none",
    "color:red;/* ; */display:none",
    "d\\69splay:none",
    "display:\\6e one",
    "display:\\00006Eone",
    "display:n\\one",
    "display:/**/\\6e one",
    "opacity:/**/0",
    "font-size:/**/0",
    "display:none/* unclosed",
    // A comment opener that isn't one must not swallow the real declaration.
    'font-family:"/*";display:none;x:"*/"',
    "background:url(/*);display:/**/none",
    "x:'\\'/*';display:/**/none",
  ]) test(style, () => expect(isHiddenStyle(style)).toBe(true));

  for (const style of [
    "/* display:none */color:red",
    "color:red;/* opacity:0 */",
    "display:/**/block",
    "font-size:/**/10px",
    "font-family:\"Fira \\43 ode\"",
    "\\110000:x",
  ]) test(`${style} stays visible`, () => expect(isHiddenStyle(style)).toBe(false));

  test("end to end", async () => {
    const { markdown } = await render('<body><p style="display:/**/none">SECRET</p><p style="d\\69splay:none">SECRET</p><p>visible</p>');
    expect(markdown).toBe("visible");
  });

  test("long styles stay linear", () => {
    const start = performance.now();
    for (const part of ["/*", "url(", '"', "\\", "'\\"]) isHiddenStyle(part.repeat(50_000));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("elements a browser never displays", () => {
  for (const html of [
    "<title>SECRET</title>",
    "<datalist><option>SECRET</datalist>",
    "<noframes>SECRET</noframes>",
    "<noembed>SECRET</noembed>",
  ]) test(html, async () => expect((await render(`<body>${html}<p>visible</p>`)).markdown).toBe("visible"));

  test("the page title is still reported", async () => {
    const out = await render("<head><title>Real title</title></head><body><p>visible</p>");
    expect(out).toEqual({ title: "Real title", markdown: "visible" });
  });
});
