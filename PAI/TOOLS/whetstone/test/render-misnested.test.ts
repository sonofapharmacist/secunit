import { describe, expect, test } from "bun:test";
import { renderHtml } from "../src/render";

const md = async (html: string) => (await renderHtml(`<body>${html}`, "https://x.test/")).markdown;

// Every case was checked against parse5: a browser keeps SECRET hidden (5547b757).
describe("misnested end tags never leak hidden text", () => {
  const cases: [string, string][] = [
    ["hidden formatting reopened after its block closes", "<div><b hidden>x</div>SECRET"],
    ["the same, hidden by style", '<div><b style="display:none">x</div>SECRET'],
    ["hidden formatting reopened after other formatting", "<i><b hidden>x</i>SECRET"],
    ["hidden block outlives a formatting end tag", "<b><p hidden>x</b>SECRET"],
    ["hidden block outlives an inline end tag", "<span><div hidden>x</span>SECRET"],
    ["hidden div outlives the </p> of a <p> it closed", "<p>a<div hidden>x</p>SECRET"],
    ["hidden form outlives the </p> of a <p> it closed", "<p>a<form hidden>x</p>SECRET"],
    ["</form> ends only the form", "<form><div hidden>x</form>SECRET"],
    ["end tag can't reach out of a hidden cell", "<div><table><tr><td hidden>x</div>SECRET</table></div>"],
    ["</li> can't reach out of a hidden list", "<ul><li><ul hidden>x</li>SECRET</ul></ul>"],
    ["</div> ends the inner div, not the hidden one", "<div hidden><p>x<div>y</p>z</div>SECRET</div>"],
    ["</b> ends the reopened b, not the hidden one", "<b hidden>x<div>y<b>z</div>z</b>SECRET"],
    ["stray cell outside a table", "<td>a<dd hidden>x</td>SECRET"],
    ["second <a> already ended the first", "<a>a<a>b</a><label hidden>x</a>SECRET"],
    ["second heading already ended the first", "<h2>a<h2>b</h2><div hidden>x</h2>SECRET"],
  ];
  for (const [name, html] of cases) test(name, async () => expect(await md(html)).not.toContain("SECRET"));
});

describe("text after a hidden element still shows", () => {
  const cases: [string, string][] = [
    ["well nested", "<div><b hidden>x</b></div>visible"],
    ["unclosed hidden span ends with its block", "<div><span hidden>x</div>visible"],
    ["unclosed hidden block ends with its block", "<div><p hidden>x</div>visible"],
    ["hidden formatting ends with its cell", "<table><tr><td><b hidden>x</td><td>visible</td></tr></table>"],
    ["misnested hidden block ends with its container", "<div><b><p hidden>x</b>y</p></div>visible"],
    ["unclosed aria-hidden icon", '<div><i aria-hidden="true"></div>visible'],
  ];
  for (const [name, html] of cases) test(name, async () => expect(await md(html)).toContain("visible"));
});
