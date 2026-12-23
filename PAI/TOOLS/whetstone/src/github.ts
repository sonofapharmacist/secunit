/**
 * GitHub through its front door: a repo, file or directory URL on github.com is read as source Markdown
 * (or source text) from the REST API or raw.githubusercontent.com, not as rendered HTML.
 *
 *   github.com/o/r                 → api.github.com/repos/o/r/readme          (raw)
 *   github.com/o/r/tree/ref/dir    → api.github.com/repos/o/r/readme/dir?ref=ref
 *   github.com/o/r/blob/ref/path   → raw.githubusercontent.com/o/r/ref/path
 *
 * Every other github.com page (issues, pulls, orgs, search) goes to the generic fetch.
 *
 * The optional token is sent only to these two API hosts over https, per hop, so a redirect elsewhere
 * never carries it. It travels to curl on stdin, never in argv, the environment or a URL.
 */
import type { Target } from "./target";

const NAME = /^[A-Za-z0-9._-]{1,100}$/;
// First path segments on github.com that are site pages, not owners.
const RESERVED = new Set([
  "about", "apps", "codespaces", "collections", "customer-stories", "enterprise", "events", "explore", "features",
  "issues", "login", "marketplace", "new", "notifications", "orgs", "pricing", "pulls", "search", "security",
  "settings", "sponsors", "topics", "trending", "users",
]);
const TOKEN_HOSTS = new Set(["api.github.com", "raw.githubusercontent.com"]);
const MARKDOWN = /\.(md|markdown|mdx|txt|rst)$/i;

export interface GithubRoute {
  apiUrl: string;
  title: string;
  /** The file's extension when the content is source code, to label its fence; null for Markdown. */
  codeLanguage: string | null;
}

const enc = (segments: string[]) => segments.map(encodeURIComponent).join("/");

export function githubRoute(url: URL): GithubRoute | null {
  const host = url.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") return null;
  const parts = url.pathname.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
  const [owner, rawRepo, kind, ref, ...rest] = parts;
  if (!owner || !rawRepo || RESERVED.has(owner.toLowerCase())) return null;
  const repo = rawRepo.replace(/\.git$/, "");
  if (!NAME.test(owner) || !NAME.test(repo)) return null;
  const base = `https://api.github.com/repos/${enc([owner, repo])}`;

  if (parts.length === 2) return { apiUrl: `${base}/readme`, title: `${owner}/${repo}`, codeLanguage: null };
  if (kind === "tree" && ref) {
    const dir = rest.length ? `/${enc(rest)}` : "";
    return { apiUrl: `${base}/readme${dir}?ref=${encodeURIComponent(ref)}`, title: `${owner}/${repo}${dir}`, codeLanguage: null };
  }
  if (kind === "blob" && ref && rest.length) {
    const file = rest.at(-1)!;
    const ext = file.includes(".") ? file.split(".").pop()!.toLowerCase() : "";
    return {
      apiUrl: `https://raw.githubusercontent.com/${enc([owner, repo, ref, ...rest])}`,
      title: `${owner}/${repo}/${rest.join("/")}`,
      codeLanguage: MARKDOWN.test(file) ? null : ext.replace(/[^a-z0-9]/g, ""),
    };
  }
  return null;
}

/** Request headers for one hop of a GitHub route. The token only goes to the API hosts over https. */
export function githubHeaders(token: string | null): (target: Target) => string[] {
  return (target) => {
    const headers = ["Accept: application/vnd.github.raw", "X-GitHub-Api-Version: 2022-11-28"];
    if (token && target.url.protocol === "https:" && TOKEN_HOSTS.has(target.host)) headers.push(`Authorization: Bearer ${token}`);
    return headers;
  };
}

/** Validate a token read from stdin. Returns null for empty input; throws on anything that isn't token-shaped. */
export function parseToken(input: string): string | null {
  const token = input.trim();
  if (!token) return null;
  if (!/^[A-Za-z0-9_]{20,255}$/.test(token)) throw new Error("the GitHub token on stdin isn't token-shaped");
  return token;
}

/** Left where an unclosed `<!--`, `<!…` or `<?…` cut the rest of the file, so the cut is visible rather than silent. */
export const UNCLOSED_COMMENT_MARK = "[whetstone: unclosed HTML comment, rest of file removed]";

/**
 * Remove what GitHub's renderer would never show a reader, so source Markdown can't carry invisible
 * instructions: HTML comments and their bogus-comment siblings, and the `[//]: # (...)` comment idiom.
 *
 * Deliberately blind to Markdown structure. Comments are removed everywhere, inside code fences and
 * inline code too. Telling code from prose means reimplementing CommonMark (fence lengths, indented
 * code, HTML blocks, list continuations), and every partial attempt left a way to smuggle a comment
 * past it. Losing an example comment from a code sample is the price; a filter like this one should
 * fail by removing too much, never too little. Both passes are linear: input is untrusted.
 *
 * Out of scope, and still visible to the reader of this output: raw HTML that GitHub's sanitizer drops
 * (`<span data-x="…">`, `<template>`), unreferenced footnote definitions, and titles of real link definitions.
 */
export function stripInvisibleMarkdown(markdown: string): string {
  return stripCommentIdiom(stripHtmlComments(markdown.replace(/\r\n?/g, "\n")));
}

/**
 * `<!-- … -->` (and the empty `<!-->`, `<!--->`), plus everything HTML5 reads as a bogus comment or
 * declaration: `<!…>` (`<!DOCTYPE …>`, `<![CDATA[…`) and `<?…>`, each to the first `>`. GitHub passes these
 * through as raw HTML and its sanitizer drops them. One left open hides the rest of the file, so it cuts there.
 */
function stripHtmlComments(s: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const lt = s.indexOf("<", i);
    if (lt === -1) return out + s.slice(i);
    out += s.slice(i, lt);
    let end: number;
    if (s.startsWith("<!--", lt)) {
      if (s.startsWith("<!-->", lt)) end = lt + 5;
      else if (s.startsWith("<!--->", lt)) end = lt + 6;
      else { const c = s.indexOf("-->", lt + 4); end = c === -1 ? -1 : c + 3; }
    } else if (s[lt + 1] === "!" || s[lt + 1] === "?") {
      const c = s.indexOf(">", lt + 2);
      end = c === -1 ? -1 : c + 1;
    } else {
      out += "<";
      i = lt + 1;
      continue;
    }
    if (end === -1) return out + UNCLOSED_COMMENT_MARK;
    i = end;
  }
}

/**
 * Start of a link reference definition with a destination nobody links to: `#`, `#frag`, `<>`, `<#…>`, or
 * `<…>` holding a space. Allows container prefixes (`> `, `- `, `1. `, any indent), an escaped or multi-line
 * label (no blank line, at most 999 characters, as CommonMark), and one line break after the colon.
 */
const IDIOM_HEAD = /(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t])))*[ \t]*\[(?:\\[^\n]|[^\]\\\n]|\n(?![ \t]*(?:\n|$))){1,999}\]:[ \t]*(?:\n[ \t>]*)?(?:#[^\s]*|<(?:#[^>\n]*|[^>\n]*[ \t][^>\n]*)?>)/y;
const CLOSER: Record<string, string> = { "(": ")", '"': '"', "'": "'" };

/** Each idiom definition, title included (it may run over lines, never past a blank one), becomes blank lines. */
function stripCommentIdiom(s: string): string {
  let out = "";
  let line = 0; // start of the line being examined
  let copied = 0; // s[0, copied) is already in out
  while (line < s.length) {
    IDIOM_HEAD.lastIndex = line;
    if (!IDIOM_HEAD.test(s)) {
      const nl = s.indexOf("\n", line);
      if (nl === -1) break;
      line = nl + 1;
      continue;
    }
    const end = idiomEnd(s, IDIOM_HEAD.lastIndex);
    out += s.slice(copied, line) + s.slice(line, end).replace(/[^\n]/g, "");
    copied = line = end;
    if (s[line] === "\n") line++;
  }
  return out + s.slice(copied);
}

/** Where a definition ends, from just after its destination: the end of the line its title closes on. */
function idiomEnd(s: string, p: number): number {
  const eol = (q: number) => { const n = s.indexOf("\n", q); return n === -1 ? s.length : n; };
  let q = p;
  while (s[q] === " " || s[q] === "\t") q++;
  if (q === eol(q)) {
    // No title on the destination's line: one may start on the next line, after any container prefix.
    const next = q + 1;
    const m = next < s.length ? /^[ \t>]*(["'(])/.exec(s.slice(next, eol(next))) : null;
    if (!m) return q;
    q = next + m.index + m[0].length - 1;
  }
  const closer = CLOSER[s[q]!];
  if (!closer) return eol(q); // junk after the destination: not a valid definition, strip the line anyway
  for (let k = q + 1; k < s.length; k++) {
    const ch = s[k];
    if (ch === "\\") { k++; continue; }
    if (ch === closer) return eol(k);
    // A blank line (spaces and tabs only, as CommonMark) ends the paragraph: the title never closed.
    if (ch === "\n" && /^[ \t]*(?:\n|$)/.test(s.slice(k + 1, eol(k + 1) + 1))) return k;
  }
  return s.length;
}

/** Source text as Markdown: Markdown with invisible parts removed, code in a fence the file can't close. */
export function githubMarkdown(body: string, route: GithubRoute): string {
  if (route.codeLanguage === null) return stripInvisibleMarkdown(body);
  const longest = Math.max(2, ...(body.match(/`{3,}/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${route.codeLanguage}\n${body.replace(/\n$/, "")}\n${fence}`;
}
