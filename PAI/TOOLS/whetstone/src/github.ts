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

/**
 * Remove what GitHub's renderer would never show a reader, so source Markdown can't carry invisible
 * instructions: HTML comments and the `[//]: # (...)` comment idiom. Fenced code is left alone.
 */
export function stripInvisibleMarkdown(markdown: string): string {
  const parts = markdown.split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[ \t]*$)/m);
  return parts
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/^ {0,3}\[[^\]]+\]:\s*(?:#|<>)(?:\s.*)?$/gm, ""),
    )
    .join("");
}

/** Source text as Markdown: Markdown with invisible parts removed, code in a fence the file can't close. */
export function githubMarkdown(body: string, route: GithubRoute): string {
  if (route.codeLanguage === null) return stripInvisibleMarkdown(body);
  const longest = Math.max(2, ...(body.match(/`{3,}/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${route.codeLanguage}\n${body.replace(/\n$/, "")}\n${fence}`;
}
