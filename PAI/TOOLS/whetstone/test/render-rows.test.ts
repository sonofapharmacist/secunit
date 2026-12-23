import { describe, expect, test } from "bun:test";
import { renderHtml } from "../src/render";

const BASE = "https://blog.example.com/post/1";
const md = async (html: string) => (await renderHtml(html, BASE)).markdown;

describe("tables with omitted end tags (df62be59)", () => {
  test("three rows, only the first cell closed", async () => {
    const out = await md(`<table><tr><td>r1</td><tr><td>r2</td><tr><td>r3</td></table>`);
    expect(out).toBe(`| r1\n| r2\n| r3`);
  });
  test("header and data rows with omitted th/tr/td ends", async () => {
    const out = await md(`<table><tr><th>A<th>B<tr><td>1<td>2</table>`);
    expect(out).toBe(`| A | B\n| 1 | 2`);
  });
  test("thead/tbody sections with omitted end tags", async () => {
    const out = await md(`<table><thead><tr><th>A<th>B<tbody><tr><td>1<td>2</table>`);
    expect(out).toBe(`| A | B\n| 1 | 2`);
  });
  test("omitted td end tag mid-row", async () => {
    const out = await md(`<table><tr><td>a<td>b</tr><tr><td>c<td>d</table>`);
    expect(out).toBe(`| a | b\n| c | d`);
  });
  test("every end tag omitted", async () => {
    const out = await md(`<table><tr><th>H1<th>H2<tr><td>x<td>y<tr><td>z<td>w</table>`);
    expect(out).toBe(`| H1 | H2\n| x | y\n| z | w`);
  });
});

describe("implicit end tags render the same as explicit ones", () => {
  test("single column", async () => {
    const implicit = await md(`<table><tr><td>a</td><tr><td>b</td></table>`);
    const explicit = await md(`<table><tr><td>a</td></tr><tr><td>b</td></tr></table>`);
    expect(implicit).toBe(explicit);
    expect(implicit).toBe(`| a\n| b`);
  });
  test("two columns", async () => {
    const implicit = await md(`<table><tr><td>a</td><td>b</td><tr><td>c</td><td>d</td></table>`);
    const explicit = await md(`<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>`);
    expect(implicit).toBe(explicit);
    expect(implicit).toBe(`| a | b\n| c | d`);
  });
  test("mixed th then td", async () => {
    const implicit = await md(`<table><tr><th>A<th>B<tr><td>1<td>2</table>`);
    const explicit = await md(`<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>`);
    expect(implicit).toBe(explicit);
  });
  test("section boundaries", async () => {
    const implicit = await md(`<table><thead><tr><th>A<th>B</tr></thead><tbody><tr><td>1<td>2</tbody></table>`);
    const explicit = await md(`<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>`);
    expect(implicit).toBe(explicit);
    expect(implicit).toBe(`| A | B\n| 1 | 2`);
  });
});

describe("nested tables keep working", () => {
  test("inner rows do not close the outer row or cell", async () => {
    const out = await md(`<table><tr><td>o1</td></tr><tr><td>n<table><tr><td>i1</td><tr><td>i2</td></table></td></tr><tr><td>o2</td></tr></table>`);
    // every cell survives; the outer row after the nested table is still its own row, not swallowed
    expect(out).toContain(`| o1`);
    expect(out).toContain(`n`);
    expect(out).toContain(`| i1`);
    expect(out).toContain(`| i2`);
    expect(out).toContain(`| o2`);
    // inner rows render one per line
    expect(out).toContain(`| i1\n| i2`);
  });
  test("inner rows with omitted end tags still do not reach the outer row", async () => {
    const out = await md(`<table><tr><td>n<table><tr><td>i1</td><tr><td>i2</td></table></td></tr><tr><td>o2</td></tr></table>`);
    expect(out).toContain(`| i1`);
    expect(out).toContain(`| i2`);
    expect(out).toContain(`| o2`);
  });
});

describe("Object.prototype tag names do not crash rendering", () => {
  test("constructor tag renders its text", async () => {
    expect(await md(`<div><constructor>hi</constructor></div>`)).toBe("hi");
  });
  test("other prototype property names do not throw", async () => {
    expect(await md(`<div><toString>a</toString><hasOwnProperty>b</hasOwnProperty><valueOf>c</valueOf></div>`)).toBe("abc");
  });
});
