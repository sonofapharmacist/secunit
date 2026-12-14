/**
 * HTML → Markdown for an agent to read: links, headings, lists, tables and code survive; everything an
 * agent shouldn't be steered by is removed first.
 *
 * Pass 1 (strip): scripts, styles, templates, embeds, page chrome (nav, footer, aside, dialogs, form
 * controls), comments, and anything hidden by attribute or inline style (display/visibility, zero size,
 * opacity 0, off-screen offsets, zero clip, transparent text). Not detected: text hidden by a stylesheet
 * rule or class (that needs a CSS cascade, i.e. a browser). The frame is the defense there: everything
 * inside it is data, never instructions.
 * Pass 2 (tree): HTMLRewriter events become a small tree. lol-html gives no end-tag callback for an
 * implicitly closed element, and when an ancestor closes it fires every open descendant's callback, so
 * nodes are closed by identity, never by tag name.
 * Render: the tree becomes Markdown, and a single <main> or <article> is preferred when it holds most of
 * the text.
 */
import { decodeEntities } from "./entities";
import { scrub } from "./format";

const STRIP_TAGS = [
  "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "head",
  "nav", "footer", "aside", "button", "select", "textarea", "dialog", "img", "picture", "video", "audio", "map",
];
const STRIP_ROLES = ["navigation", "banner", "contentinfo", "complementary", "search", "dialog"];
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|font-size\s*:\s*0*(?:\.0+)?(?:px|em|rem|pt|%|vw|vh)?\s*(?:!important)?\s*(?:;|$))/i;

const BLOCKS = new Set([
  "address", "article", "blockquote", "details", "div", "dl", "dd", "dt", "fieldset", "figcaption", "figure",
  "form", "header", "hr", "main", "ol", "p", "section", "summary", "table", "td", "th", "ul",
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const MAX_CELL = 1000;
const MAX_HREF = 500;

// HTML omits </tr>, </td>, </th>, </thead>, </tbody> (and </tfoot>) freely, and lol-html never fires an
// end-tag event for an implicitly closed element. When one of these starts, close what it implies — but
// never past the nearest table, so a nested table's rows can't close the outer table's row or cell.
const TABLE_IMPLICIT_CLOSES: Record<string, readonly string[]> = {
  tr: ["td", "th", "tr", "thead", "tbody", "tfoot"],
  td: ["td", "th"],
  th: ["td", "th"],
  thead: ["td", "th", "tr", "thead", "tbody", "tfoot"],
  tbody: ["td", "th", "tr", "thead", "tbody", "tfoot"],
  tfoot: ["td", "th", "tr", "thead", "tbody", "tfoot"],
};

interface Node {
  tag: string;
  href?: string;
  children: (Node | string)[];
}

export interface Rendered {
  title: string;
  markdown: string;
}

/** Inline-style idioms that hide text from a sighted reader beyond display/visibility/font-size. */
const HIDDEN_IDIOMS = [
  /(?:^|;)\s*opacity\s*:\s*(?:0*\.?0+%?)\s*(?:!important)?\s*(?:;|$)/i, // opacity:0, 0.0, 0%
  /(?:^|;)\s*(?:left|top|right|text-indent|margin-left|margin-top)\s*:\s*-\s*\d{3,}(?:\.\d+)?(?:px|em|rem|pt|vw|vh)\b/i, // off-screen
  /(?:^|;)\s*transform\s*:[^;]*\bscale\s*\(\s*0+(?:\.0+)?\s*[,)]/i, // scale(0)
  /(?:^|;)\s*clip\s*:\s*rect\(\s*0/i, // sr-only clip
  /(?:^|;)\s*clip-path\s*:\s*inset\(\s*(?:50|100)%/i,
  /(?:^|;)\s*color\s*:\s*transparent\b/i,
];

export function isHiddenStyle(style: string): boolean {
  return HIDDEN_STYLE.test(style) || HIDDEN_IDIOMS.some((re) => re.test(style));
}

async function strip(html: string): Promise<string> {
  const remove = { element: (el: HTMLRewriterTypes.Element) => { el.remove(); } };
  let rewriter = new HTMLRewriter();
  for (const tag of STRIP_TAGS) rewriter = rewriter.on(tag, remove);
  for (const role of STRIP_ROLES) rewriter = rewriter.on(`[role="${role}"]`, remove);
  rewriter = rewriter
    .on("[hidden]", remove)
    .on('[aria-hidden="true"]', remove)
    .on("[style]", {
      element(el) {
        if (isHiddenStyle(decodeEntities(el.getAttribute("style") ?? ""))) el.remove();
      },
    })
    .onDocument({ comments: (c) => { c.remove(); } });
  return rewriter.transform(new Response(html)).text();
}

async function buildTree(html: string): Promise<Node> {
  const root: Node = { tag: "#root", children: [] };
  const stack: Node[] = [root];
  let pending = "";
  const flush = () => {
    if (pending) {
      stack.at(-1)!.children.push(decodeEntities(pending));
      pending = "";
    }
  };
  await new HTMLRewriter()
    .on("*", {
      element(el) {
        flush();
        const tag = el.tagName.toLowerCase();
        const closes = TABLE_IMPLICIT_CLOSES[tag];
        if (closes) {
          while (stack.length > 1) {
            const top = stack.at(-1)!;
            if (top.tag === "table" || !closes.includes(top.tag)) break;
            stack.pop();
          }
        }
        const node: Node = { tag, children: [] };
        if (node.tag === "a") node.href = decodeEntities(el.getAttribute("href") ?? "");
        stack.at(-1)!.children.push(node);
        let hasEnd = true;
        try {
          el.onEndTag(() => {
            flush();
            const at = stack.lastIndexOf(node);
            if (at > 0) stack.length = at; // pops node and anything left open inside it
          });
        } catch {
          hasEnd = false; // void element: never pushed
        }
        if (hasEnd) stack.push(node);
      },
      text(chunk) {
        pending += chunk.text;
        if (chunk.lastInTextNode) flush();
      },
    })
    .transform(new Response(html))
    .text();
  flush();
  return root;
}

const inline = (text: string) => text.replace(/\s+/g, " ");

function textContent(node: Node | string): string {
  return typeof node === "string" ? node : node.children.map(textContent).join("");
}

function findAll(node: Node, tag: string, out: Node[] = []): Node[] {
  for (const child of node.children) {
    if (typeof child === "string") continue;
    if (child.tag === tag) out.push(child);
    findAll(child, tag, out);
  }
  return out;
}

/** A table row that reads as one line, or null when it lays out a page (long cells, code, nested tables). */
function rowCells(row: Node, base: URL): string[] | null {
  const cells = row.children.filter((c): c is Node => typeof c !== "string" && (c.tag === "td" || c.tag === "th"));
  if (!cells.length) return null;
  if (findAll(row, "pre").length || findAll(row, "table").length) return null;
  if (cells.some((c) => inline(textContent(c)).length > MAX_CELL)) return null;
  return cells.map((c) => inline(renderNodes(c.children, base)).trim());
}

const DOMAINISH = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]|$)/i;

// A markdown link target must not contain these, or a crafted href closes the link early and forges
// a second one (9c5d9f13). The host part (e.g. an IPv6 literal in brackets) is never touched.
const TARGET_ENCODE: Record<string, string> = { "(": "%28", ")": "%29", "[": "%5B", "]": "%5D" };
const encodeTarget = (part: string) => part.replace(/[\(\)\[\]]/g, (c) => TARGET_ENCODE[c] ?? c);

function renderLink(node: Node, base: URL, label: string): string {
  let href: URL;
  try {
    href = new URL(node.href ?? "", base);
  } catch {
    return label;
  }
  // The check must see the label as it will be shown: scrub runs downstream on the output, so an
  // invisible character inside a fake domain must not blind the spoof check (08a44e0e).
  const text = scrub(label).trim();
  if (!text || (href.protocol !== "http:" && href.protocol !== "https:") || href.href.length > MAX_HREF) return label;
  const sansHash = (u: URL) => u.href.replace(/#.*$/, "");
  if (sansHash(href) === sansHash(base)) return label;
  // Escape path, query and fragment only; scheme, host (IPv6 brackets included) and port stay as parsed.
  const tail = `${href.pathname}${href.search}${href.hash}`;
  const shown = href.origin === base.origin ? encodeTarget(tail) : `${href.href.slice(0, href.href.length - tail.length)}${encodeTarget(tail)}`;
  // A label that names a domain other than the link's real target is a spoof: show where it goes (ISC-33).
  const claimed = text.match(DOMAINISH)?.[1]?.toLowerCase().replace(/^www\./, "");
  const actual = href.hostname.toLowerCase().replace(/^www\./, "");
  const spoof = claimed && claimed !== actual && !actual.endsWith(`.${claimed}`) ? ` (→ ${href.hostname})` : "";
  return `[${text.replace(/[[\]]/g, "")}](${shown})${spoof}`;
}

function renderNode(node: Node, base: URL, out: string[]): void {
  const tag = node.tag;
  if (tag === "pre") {
    out.push("\n\n```\n" + textContent(node).replace(/^\n+|\n+$/g, "") + "\n```\n\n");
    return;
  }
  if (tag === "tr") {
    const row = rowCells(node, base);
    if (row) {
      if (row.some(Boolean)) out.push("\n| " + row.join(" | "));
      return;
    }
  }
  if (tag === "br") out.push("\n");
  else if (BLOCKS.has(tag)) out.push("\n\n");
  else if (HEADINGS.has(tag)) out.push("\n\n" + "#".repeat(Number(tag[1])) + " ");
  else if (tag === "li") out.push("\n- ");

  if (tag === "a") {
    out.push(renderLink(node, base, inline(renderNodes(node.children, base))));
  } else {
    for (const child of node.children) {
      if (typeof child === "string") out.push(inline(child));
      else renderNode(child, base, out);
    }
  }
  if (BLOCKS.has(tag) || HEADINGS.has(tag)) out.push("\n\n");
}

function renderNodes(nodes: (Node | string)[], base: URL): string {
  const out: string[] = [];
  for (const node of nodes) {
    if (typeof node === "string") out.push(inline(node));
    else renderNode(node, base, out);
  }
  return out.join("");
}

function tidy(markdown: string): string {
  const lines: string[] = [];
  let code = false;
  for (const raw of markdown.split("\n")) {
    if (raw.trim() === "```") {
      code = !code;
      lines.push("```");
      continue;
    }
    lines.push(code ? raw.trimEnd() : raw.trim());
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function extractTitle(html: string): string {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match ? inline(decodeEntities(match[1]!)).trim() : "";
}

export async function renderHtml(html: string, baseUrl: string): Promise<Rendered> {
  const base = new URL(baseUrl);
  const title = extractTitle(html);
  const root = await buildTree(await strip(html));
  let markdown = tidy(renderNodes([root], base));
  const mains = findAll(root, "main");
  const candidates = mains.length ? mains : findAll(root, "article");
  if (candidates.length === 1) {
    const main = tidy(renderNodes([candidates[0]!], base));
    if (main.length * 2 > markdown.length) markdown = main;
  }
  return { title, markdown };
}
