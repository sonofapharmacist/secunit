/**
 * HTML → Markdown for an agent to read: links, headings, lists, tables and code survive; everything an
 * agent shouldn't be steered by is removed first.
 *
 * Tree: HTMLRewriter events become a small tree. lol-html gives no end-tag callback for an implicitly
 * closed element, and when an ancestor closes it fires every open descendant's callback. So each end tag
 * is handled once, by name, against our own stack, which follows the spec more closely (see endTag).
 * Dropped while building: scripts, styles, templates, embeds, page chrome (nav, footer, aside, dialogs,
 * form controls), comments, and anything hidden by attribute or inline style (display/visibility, zero
 * size, opacity 0, off-screen offsets, zero clip, transparent text). A dropped node stays on the stack
 * but is never attached, so its content goes with it. Not detected: text hidden by a stylesheet rule or
 * class (that needs a CSS cascade, i.e. a browser). The frame is the defense there: everything inside it
 * is data, never instructions.
 * Hiding is done here, not with el.remove(): lol-html keeps an element with an omitted end tag open
 * until its parent closes, so removing `<p hidden>a<p>b` also removed b (6b16dfb8). The tree applies the
 * spec's implied end tags instead (see impliedCloses). Getting these wrong one way loses visible text;
 * the other way leaks hidden text, so every rule only closes where the HTML spec closes, and anything
 * it doesn't model stays hidden. Over-hides: a hidden element left open inside the one being closed, headings, ruby, options, <form> or <table> after an
 * unclosed hidden <p>, anything inside svg/math/select, and nesting past MAX_WALK. Misnested end tags
 * (5547b757) over-hide too: lol-html doesn't report an end tag it can't match, so a hidden element that a
 * browser keeps open or reopens (`<b><p hidden>x</b>y`, `<div><b hidden>x</div>y`) stays hidden here until
 * an enclosing element closes it, even if its own late end tag follows. Fuzzed against parse5 on 2026-12-26,
 * about 1 random tag-soup page in 10,000 still leaked (was 1 in 25), mostly table parts outside a table.
 * Render: the tree becomes Markdown, and a single <main> or <article> is preferred when it holds most of
 * the text.
 */
import { decodeEntities } from "./entities";
import { scrub } from "./format";

const STRIP_TAGS = new Set([
  "script", "style", "noscript", "template", "svg", "canvas", "iframe", "object", "embed", "head",
  "nav", "footer", "aside", "button", "select", "textarea", "dialog", "img", "picture", "video", "audio", "map",
  // Never displayed by a browser. The page title is read separately (extractTitle).
  "title", "datalist", "noframes", "noembed",
]);
const STRIP_ROLES = new Set(["navigation", "banner", "contentinfo", "complementary", "search", "dialog"]);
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
  tr: ["td", "th", "tr"], // not its section: rows belong inside a hidden <tbody>
  td: ["td", "th"],
  th: ["td", "th"],
  thead: ["td", "th", "tr", "thead", "tbody", "tfoot"],
  tbody: ["td", "th", "tr", "thead", "tbody", "tfoot"],
  tfoot: ["td", "th", "tr", "thead", "tbody", "tfoot"],
};

// Implied end tags in the body (HTML spec, "in body" insertion mode). Start tags that close an open <p>
// in button scope. Left out, because keeping the <p> open can only over-hide: <table> (doesn't close it
// in quirks mode) and <form> (ignored while another form is open).
const CLOSES_P = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog", "dir", "div", "dl", "fieldset",
  "figcaption", "figure", "footer", "header", "hgroup", "hr", "listing", "main", "menu", "nav", "ol", "p",
  "plaintext", "pre", "search", "section", "summary", "ul", "xmp", "h1", "h2", "h3", "h4", "h5", "h6", "li", "dd", "dt",
]);
const BUTTON_SCOPE = new Set(["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template", "button"]);
// The spec's "special" category: the li/dd/dt search for an open item stops at these.
const SPECIAL = new Set([
  "address", "applet", "area", "article", "aside", "base", "basefont", "bgsound", "blockquote", "body", "br",
  "button", "caption", "center", "col", "colgroup", "dd", "details", "dir", "div", "dl", "dt", "embed", "fieldset",
  "figcaption", "figure", "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head",
  "header", "hgroup", "hr", "html", "iframe", "img", "input", "keygen", "li", "link", "listing", "main", "marquee",
  "menu", "meta", "nav", "noembed", "noframes", "noscript", "object", "ol", "p", "param", "plaintext", "pre",
  "script", "search", "section", "select", "source", "style", "summary", "table", "tbody", "td", "template",
  "textarea", "tfoot", "th", "thead", "title", "tr", "track", "ul", "wbr", "xmp",
]);
// Formatting elements: closing an ancestor doesn't end these, a browser reopens them for the text after.
const FORMATTING = new Set(["a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"]);
// Closing one of these also forgets the formatting elements opened inside it.
const FORMATTING_MARKERS = new Set(["td", "th", "caption", "applet", "marquee", "object", "template"]);
// An end tag can't reach past these to the element it names; table parts are stopped only by a table.
const SCOPE = new Set(["applet", "caption", "html", "table", "td", "th", "marquee", "object", "template", "svg", "math"]);
const TABLE_PARTS = new Set(["table", "caption", "colgroup", "thead", "tbody", "tfoot", "tr", "td", "th"]);
const TABLE_SCOPE = new Set(["html", "table", "template"]);
// Other parsing rules apply inside these, so nothing is implicitly closed there.
const NO_IMPLIED_CLOSES = new Set(["svg", "math", "select"]);
// How far up the stack to look for an open <p> or item. Keeps deep nesting linear.
const MAX_WALK = 512;
// Elements nested deeper than this join their parent's content instead of nesting further, so rendering
// (which recurses) can't overflow the call stack (64a16f6a). Chrome's parser caps depth at 512 too.
const MAX_DEPTH = 512;
// What may sit inside <head>; any other start tag (or non-space text) right inside it ends it.
const HEAD_CONTENT = new Set(["base", "basefont", "bgsound", "link", "meta", "title", "noscript", "noframes", "style", "script", "template", "head"]);

interface Node {
  tag: string;
  drop?: boolean;
  /** Inside (or itself) svg, math or select. */
  frozen?: boolean;
  /** A hidden formatting element: reopened when an ancestor's end tag closes it. */
  reopens?: boolean;
  /** A browser may have closed this already, so its end tag must not end anything hidden. */
  doubtful?: boolean;
  /** Itself or an ancestor was dropped when it opened. Can stay true after that ancestor ends early: over-hides. */
  hidden?: boolean;
  /** The nearest <a> and <nobr> open around it, so opening another needn't search the stack (b0e6bf29). */
  openA?: Node;
  openNobr?: Node;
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

// Strings, url() and escapes are matched so that a `/*` inside one isn't taken for a comment.
const CSS_COMMENT = /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?|url\((?:\\[\s\S]|[^)\\])*\)?|\\[\s\S]|\/\*[\s\S]*?(?:\*\/|$)/gi;
const stripCssComments = (css: string) => css.replace(CSS_COMMENT, (m) => (m.startsWith("/*") ? "" : m));
const decodeCssEscapes = (css: string) =>
  css.replace(/\\(?:([0-9a-f]{1,6})(?:\r\n|\s)?|([^\n]))/gi, (_, hex?: string, char?: string) => {
    if (!hex) return char ?? "";
    const code = parseInt(hex, 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\uFFFD";
  });

/**
 * True when an inline style hides its element. CSS allows comments and escapes anywhere
 * (`display:/**\/none`, `d\69splay:none`), so the cleaned forms are checked as well as the raw one:
 * cleaning can only add matches, never lose one.
 */
export function isHiddenStyle(style: string): boolean {
  const bare = stripCssComments(style);
  return [...new Set([style, bare, decodeCssEscapes(style), decodeCssEscapes(bare)])].some(
    (css) => HIDDEN_STYLE.test(css) || HIDDEN_IDIOMS.some((re) => re.test(css)),
  );
}

/** Hidden from sight, unlike aria-hidden or a stripped role: a browser still shows that text. */
function isUnseen(el: HTMLRewriterTypes.Element): boolean {
  if (el.hasAttribute("hidden")) return true;
  const style = el.getAttribute("style");
  return style !== null && isHiddenStyle(decodeEntities(style));
}

function isDropped(el: HTMLRewriterTypes.Element, tag: string): boolean {
  if (STRIP_TAGS.has(tag) || isUnseen(el)) return true;
  if (STRIP_ROLES.has((el.getAttribute("role") ?? "").trim().toLowerCase())) return true;
  return el.getAttribute("aria-hidden") === "true";
}

/**
 * Pops stack[at] and everything above it, unless something above it is hidden. A browser may not agree
 * that the hidden element ends here: it reopens `<b hidden>` after the close, and `<p><form hidden>`
 * had already closed the <p>.
 */
function popFrom(stack: Node[], at: number): boolean {
  for (let i = at + 1; i < stack.length; i++) {
    if (stack[i]!.drop) return false;
  }
  stack.length = at;
  return true;
}

const nearestOpen = (top: Node, tag: "a" | "nobr"): Node | undefined => (top.tag === tag ? top : tag === "a" ? top.openA : top.openNobr);

/** Opens a node inside the current one. A dropped node is never attached: its whole subtree is discarded. */
function open(stack: Node[], node: Node): void {
  const parent = stack.at(-1)!;
  node.hidden = node.drop || parent.hidden;
  node.openA = nearestOpen(parent, "a");
  node.openNobr = nearestOpen(parent, "nobr");
  if (!node.drop) {
    if (stack.length > MAX_DEPTH) {
      if (!FORMATTING.has(node.tag)) parent.children.push(" ");
      node.children = parent.children;
    } else parent.children.push(node);
  }
  stack.push(node);
}

/** Applies the end tags a start tag implies before it is inserted (HTML spec, body insertion mode). */
function impliedCloses(stack: Node[], tag: string): void {
  if (stack.at(-1)!.frozen) return;
  const floor = Math.max(0, stack.length - 1 - MAX_WALK);

  // <head>: ends at the first tag that can't live there, but only when head is the current node, so
  // <head><template> or <head><noscript> content never surfaces.
  if (stack.length > 1 && stack.at(-1)!.tag === "head" && !HEAD_CONTENT.has(tag)) stack.pop();

  // Own keys only: `<constructor>` must not find Object.prototype.constructor (423077df).
  const closes = Object.hasOwn(TABLE_IMPLICIT_CLOSES, tag) ? TABLE_IMPLICIT_CLOSES[tag] : undefined;
  if (closes) {
    // Whatever is still open inside the cell (<b>, <p>, <a>) ends with it (9563ef71).
    for (;;) {
      let i = stack.length - 1;
      while (i > floor && !closes.includes(stack[i]!.tag) && !TABLE_SCOPE.has(stack[i]!.tag)) i--;
      if (i <= floor || !closes.includes(stack[i]!.tag)) break;
      // Outside a table a browser ignores these tags, so nothing else may end with them.
      if (i < stack.length - 1 && !stack.slice(floor, i).some((n) => n.tag === "table")) break;
      if (!popFrom(stack, i)) break;
    }
  }

  if (tag === "li" || tag === "dd" || tag === "dt") {
    const items = tag === "li" ? ["li"] : ["dd", "dt"];
    for (let i = stack.length - 1; i > floor; i--) {
      const t = stack[i]!.tag;
      if (items.includes(t)) {
        popFrom(stack, i);
        break;
      }
      if (SPECIAL.has(t) && t !== "address" && t !== "div" && t !== "p") break;
    }
  }

  if (CLOSES_P.has(tag)) {
    for (let i = stack.length - 1; i > floor; i--) {
      const t = stack[i]!.tag;
      if (t === "p") {
        popFrom(stack, i);
        break;
      }
      if (BUTTON_SCOPE.has(t)) break;
    }
  }
}

/** Applies an end tag as the HTML spec would, or leaves more open than the spec where it can't tell. */
function endTag(stack: Node[], tag: string): void {
  // Text after </body> or </html> still lands in whatever was open.
  if (tag === "body" || tag === "html") return;
  const floor = Math.max(0, stack.length - 1 - MAX_WALK);
  let at = stack.length - 1;
  while (at > floor && stack[at]!.tag !== tag) at--;
  if (at <= floor) return;
  const above = stack.slice(at + 1);
  const special = above.some((n) => SPECIAL.has(n.tag));

  const blocks = TABLE_PARTS.has(tag) ? TABLE_SCOPE : SCOPE;
  if (above.some((n) => blocks.has(n.tag))) return;
  if (above.some((n) => n.drop)) {
    if (stack[at]!.doubtful || stack[at]!.frozen) return;
    if (tag === "p" && above.some((n) => n.tag === "form")) return; // <form> closes <p>, unless it was ignored
  }
  // Outside a table, a browser ignores <td> and the like, so the end tag closes nothing either.
  if (TABLE_PARTS.has(tag) && tag !== "table" && stack.at(-1)!.hidden && !stack.slice(floor, at).some((n) => n.tag === "table")) return;
  if (tag === "p" && above.some((n) => n.tag === "button")) return;
  if (tag === "li" && above.some((n) => n.tag === "ul" || n.tag === "ol")) return;
  if (!FORMATTING.has(tag) && !SPECIAL.has(tag) && special) return;

  // </b> with a block open inside, and </form>, end only that element; what's inside stays open.
  if (tag === "form" || (FORMATTING.has(tag) && special)) {
    stack.splice(at, 1);
    return;
  }
  stack.length = at;
  if (FORMATTING_MARKERS.has(tag)) return;
  const marker = above.findIndex((n) => FORMATTING_MARKERS.has(n.tag));
  const reopened = above.slice(0, marker < 0 ? undefined : marker).filter((n) => FORMATTING.has(n.tag));
  // Visible ones matter only near hidden text: a later </b> has to end the reopened <b>, not an outer one.
  if (!reopened.some((n) => n.reopens) && !stack.at(-1)!.hidden) return;
  for (const n of reopened) open(stack, { ...n, drop: n.reopens, children: [] });
}

async function buildTree(html: string): Promise<Node> {
  const root: Node = { tag: "#root", children: [] };
  const stack: Node[] = [root];
  let pending = "";
  let pageHidden = false;
  const flush = () => {
    if (pending) {
      // Text right inside <head> ends it, as a start tag would.
      if (stack.length > 1 && stack.at(-1)!.tag === "head" && /\S/.test(pending)) stack.pop();
      stack.at(-1)!.children.push(decodeEntities(pending));
      pending = "";
    }
  };
  await new HTMLRewriter()
    .on("*", {
      element(el) {
        flush();
        const tag = el.tagName.toLowerCase();
        impliedCloses(stack, tag);
        // These end an earlier one of their kind, but not in every case the stack can show.
        const top = stack.at(-1)!;
        if (tag === "a" || tag === "nobr") {
          const earlier = nearestOpen(top, tag); // any before that one were marked when it opened
          if (earlier) earlier.doubtful = true;
        }
        if ((HEADINGS.has(tag) && HEADINGS.has(top.tag)) || (tag === "table" && top.tag === "table")) top.doubtful = true;
        const node: Node = { tag, children: [] };
        if (node.tag === "a") node.href = decodeEntities(el.getAttribute("href") ?? "");
        if (top.frozen || NO_IMPLIED_CLOSES.has(tag)) node.frozen = true;
        if (isDropped(el, tag)) {
          node.drop = true;
          node.reopens = FORMATTING.has(tag) && isUnseen(el);
          // Wherever it appears, a browser merges this tag's attributes onto the page's own <body>/<html>.
          if (tag === "body" || tag === "html") pageHidden = true;
        }
        try {
          el.onEndTag((end) => {
            flush();
            // Any other name is an ancestor's end tag, reported again for each element open inside it.
            if (end.name.toLowerCase() === tag) endTag(stack, tag);
          });
        } catch {
          if (!node.drop) top.children.push(node); // void element: never on the stack
          return;
        }
        open(stack, node);
      },
      text(chunk) {
        pending += chunk.text;
        if (chunk.lastInTextNode) flush();
      },
    })
    .transform(new Response(html))
    .text();
  flush();
  if (pageHidden) root.children = [];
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
// a second one (9c5d9f13). The origin keeps an IPv6 literal's brackets but escapes the rest: WHATWG
// allows `)` in a host (cebc28c3).
const encodeTarget = (part: string) => part.replace(/[()[\]<>\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
const encodeOrigin = (origin: string) => origin.replace(/[()<>\s]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

function renderLink(node: Node, base: URL, label: string): string {
  let href: URL;
  try {
    href = new URL(node.href ?? "", base);
  } catch {
    return label;
  }
  // The check must see the label as it will be shown: scrub runs downstream on the output, so an
  // invisible character inside a fake domain must not blind the spoof check (08a44e0e).
  // Brackets are dropped from the shown label, so drop them before the check too (fc4e7c38).
  const text = scrub(label).replace(/[[\]]/g, "").trim();
  if (!text || (href.protocol !== "http:" && href.protocol !== "https:") || href.href.length > MAX_HREF) return label;
  const sansHash = (u: URL) => u.href.replace(/#.*$/, "");
  if (sansHash(href) === sansHash(base)) return label;
  // Credentials never reach the agent, and userinfo is where a `)` could close the link early (0a3ca119).
  // Built from origin + tail, never by slicing href.href, which keeps a bare `?` or `#` (710e50f6).
  const tail = `${href.pathname}${href.search}${href.hash}`;
  // A path starting with // would read as a link to another host, so it keeps its origin (8ecb82de).
  const shown = href.origin === base.origin && !tail.startsWith("//") ? encodeTarget(tail) : `${encodeOrigin(href.origin)}${encodeTarget(tail)}`;
  // A label that names a domain other than the link's real target is a spoof: show where it goes (ISC-33).
  // scrub keeps some invisible characters (emoji selectors, joiners); none may split the domain here (2a6ab2a7).
  const claimed = text.replace(/\p{Default_Ignorable_Code_Point}/gu, "").match(DOMAINISH)?.[1]?.toLowerCase().replace(/^www\./, "");
  const actual = href.hostname.toLowerCase().replace(/^www\./, "");
  const spoof = claimed && claimed !== actual && !actual.endsWith(`.${claimed}`) ? ` (→ ${href.hostname})` : "";
  return `[${text}](${shown})${spoof}`;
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
  const root = await buildTree(html);
  let markdown = tidy(renderNodes([root], base));
  const mains = findAll(root, "main");
  const candidates = mains.length ? mains : findAll(root, "article");
  if (candidates.length === 1) {
    const main = tidy(renderNodes([candidates[0]!], base));
    if (main.length * 2 > markdown.length) markdown = main;
  }
  return { title, markdown };
}
