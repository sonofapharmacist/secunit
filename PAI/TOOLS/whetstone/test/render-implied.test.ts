import { describe, expect, test } from "bun:test";
import { renderHtml } from "../src/render";

const md = async (html: string) => (await renderHtml(html, "https://blog.example.com/post/1")).markdown;

// 6b16dfb8: hiding an element whose end tag is omitted must not take the content after it.
describe("implied end tags keep visible text (6b16dfb8)", () => {
  const cases: [string, string][] = [
    ["hidden p closed by next p", "<div><p hidden>SECRET<p>visible</div>"],
    ["missing </head>", "<html><head><title>t</title><style>x{}</style><body><p>visible</p>"],
    ["missing </head>, bare text", "<head><meta charset=utf-8>visible"],
    ["hidden li closed by next li", "<ul><li hidden>SECRET<li>visible</ul>"],
    ["hidden li with div inside", "<ul><li hidden><div>SECRET<li>visible</ul>"],
    ["hidden dt closed by dd", "<dl><dt hidden>SECRET<dd>visible</dl>"],
    ["hidden p closed by div", '<p style="display:none">SECRET<div>visible</div>'],
    ["hidden p closed by heading", "<p hidden>SECRET<h2>visible</h2>"],
    ["hidden td closed by td", "<table><tr><td hidden>SECRET<td>visible</table>"],
  ];
  for (const [name, html] of cases) {
    test(name, async () => {
      const out = await md(html);
      expect(out).toContain("visible");
      expect(out).not.toContain("SECRET");
    });
  }
});

// The other direction: a browser keeps these hidden, so the agent must not see them.
describe("implied closes never leak hidden text", () => {
  const cases: [string, string][] = [
    ["p closed inside hidden div", "<div hidden><p>a<p>SECRET</div><p>visible"],
    ["hidden formatting reopened after p close", "<p><b hidden>x<div>SECRET</div>"],
    ["hidden formatting reopened in next li", "<ul><li><i hidden>x<li>SECRET</ul>"],
    ["head > template content", "<head><template><div>SECRET</div></template></head><p>visible"],
    ["head > noscript content", "<head><noscript><div>SECRET</div></noscript></head><p>visible"],
    ["table does not close hidden p (quirks)", "<p hidden>x<table><tr><td>SECRET</table>"],
    ["li inside nested list stays in hidden li", "<ul><li hidden><ul><li>SECRET</ul></ul><p>visible"],
    ["p in button scope only", "<p hidden><button>x<div>SECRET</div></button>"],
    ["comment markup", "<p>visible</p><!-- <p>SECRET</p> -->"],
    // Found by review of the first version of this fix.
    ["rows in a hidden tbody", "<table><tbody hidden><tr><td>SECRET<tr><td>SECRET</table>"],
    ["rows in a hidden tfoot", "<table><tfoot hidden><tr><td>SECRET</td></tr></tfoot></table>"],
    ["div in math in hidden p", "<p hidden>x<math><mi><div>SECRET</div></mi></math>"],
    ["div in svg in hidden p", "<p hidden>x<svg><foreignObject><div>SECRET</div>"],
    ["li in math in hidden li", "<li hidden>x<math><mi><li>SECRET</li>"],
    ["div in select in hidden p", "<p hidden>x<select><div>SECRET</div></select>SECRET"],
    ["nested form is ignored", "<form><p hidden>x<form>SECRET"],
    ["form still open after its parent closed", "<body><div><form></div><p hidden>x<form>SECRET"],
    ["heading after reopened formatting", "<p>a<em>b<h2 hidden>x<h2>SECRET"],
    // Found by fuzzing against parse5.
    ["hidden form inside p", "<body><p><form hidden><div>SECRET</div>"],
    ["hidden div between two li", "<body><table><li><td></td><div hidden><li>SECRET"],
    ["late <body hidden> hides the page", "<head>SECRET<body hidden>SECRET"],
    ["text after </body> of a hidden body", "<head><body hidden></body>SECRET"],
    ["dropped nav, unclosed p inside", "<nav><p>SECRET<p>SECRET</nav><p>visible"],
  ];
  for (const [name, html] of cases) {
    test(name, async () => {
      expect(await md(html)).not.toContain("SECRET");
    });
  }
});

test("deep nesting stays linear", async () => {
  const start = performance.now();
  // Rendering recurses, so this depth is kept below the stack limit.
  await md("<p><button>" + "<div>".repeat(5000));
  await md("<nav>" + "<div>".repeat(40000) + "</nav>"); // dropped, so never rendered
  expect(performance.now() - start).toBeLessThan(2000);
});
