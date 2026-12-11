/**
 * robots.txt, read the way GP decided (ISA 2026-12-03): Whetstone is one person's reader, not a crawler,
 * so only groups that name AI agents are honored. `Claude-User` is checked first, then `ClaudeBot`.
 * `User-agent: *` groups target search crawlers and are not evaluated.
 *
 * Matching follows RFC 9309: the longest matching pattern wins, Allow wins a tie, `*` matches any run of
 * characters and a trailing `$` anchors the end. An unreachable or unusable robots.txt means proceed, with
 * `robots: unavailable` in the provenance header: a courtesy check doesn't fail closed.
 *
 * Results are cached in memory for one run. Nothing is written to disk.
 */
import { DEADLINE_MS, safeFetch, type FetchOptions } from "./fetch";
import { Refusal, type Target } from "./target";

export const AI_AGENTS = ["claude-user", "claudebot"] as const;
const ROBOTS_MAX_BYTES = 512 << 10; // RFC 9309 asks parsers to read at least 500 KiB
const ROBOTS_DEADLINE_MS = 10_000;

interface Rule {
  allow: boolean;
  pattern: string;
  line: string;
}

export type Groups = Map<string, Rule[]>;

function normalizePercent(text: string): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    out += code > 0x7e || code < 0x21 ? encodeURIComponent(ch) : ch;
  }
  return out.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase());
}

/** Group rules by the user-agent product tokens that introduce them (lowercased). Groups for the same agent merge. */
export function parseRobots(text: string): Groups {
  const groups: Groups = new Map();
  let agents: string[] = [];
  let inAgentLines = false;
  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!inAgentLines) agents = [];
      inAgentLines = true;
      const token = value.split(/[\s/]/)[0]!.toLowerCase();
      if (!token) continue;
      agents.push(token);
      // A group with no rules still names the agent, which then has nothing disallowed.
      if (!groups.has(token)) groups.set(token, []);
    } else if (key === "allow" || key === "disallow") {
      inAgentLines = false;
      if (!value) continue; // an empty Disallow allows everything: it adds no rule
      const rule = { allow: key === "allow", pattern: normalizePercent(value), line: `${key === "allow" ? "Allow" : "Disallow"}: ${value}` };
      for (const agent of agents) groups.get(agent)!.push(rule);
    }
    // Sitemap, Crawl-delay and unknown records neither start nor end a group.
  }
  return groups;
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${regex}${anchored ? "$" : ""}`).test(path);
}

export interface RobotsDecision {
  allowed: boolean;
  /** The AI agent whose group decided, if any named one. */
  agent: string | null;
  rule: string | null;
}

/** Evaluate a path (with its query) against the AI-agent groups only. */
export function evaluate(groups: Groups, pathAndQuery: string): RobotsDecision {
  const path = normalizePercent(pathAndQuery || "/");
  if (path === "/robots.txt") return { allowed: true, agent: null, rule: null };
  for (const agent of AI_AGENTS) {
    const rules = groups.get(agent);
    if (!rules) continue;
    let best: Rule | null = null;
    for (const rule of rules) {
      if (!patternMatches(rule.pattern, path)) continue;
      if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
    }
    return { allowed: best ? best.allow : true, agent, rule: best?.line ?? null };
  }
  return { allowed: true, agent: null, rule: null };
}

export type RobotsVerdict = "allowed" | "unavailable";

/**
 * A per-run robots checker. `check` throws a Refusal when an AI-agent group disallows the target, and
 * records whether every origin's robots.txt could be read. The robots.txt fetch goes through safeFetch,
 * so it gets the same address, port and Reddit checks as the page itself.
 */
export function robotsChecker(fetchOptions: FetchOptions = {}) {
  const cache = new Map<string, Promise<Groups | null>>();
  let unavailable = false;

  const load = (origin: string): Promise<Groups | null> => {
    let pending = cache.get(origin);
    if (!pending) {
      pending = (async () => {
        try {
          const result = await safeFetch(`${origin}/robots.txt`, {
            ...fetchOptions,
            maxBytes: ROBOTS_MAX_BYTES,
            // Robots spends at most a third of the page's budget, so a slow robots.txt can't starve the page.
            deadlineMs: Math.min(ROBOTS_DEADLINE_MS, Math.floor((fetchOptions.deadlineMs ?? DEADLINE_MS) / 3)),
            checkHop: undefined,
          });
          // A site that answers /robots.txt with an HTML page has no robots.txt.
          if (result.contentType === "text/html" || result.contentType === "application/xhtml+xml") return null;
          return parseRobots(new TextDecoder().decode(result.body));
        } catch {
          return null; // 4xx, 5xx, timeout, refusal: proceed and say so
        }
      })();
      cache.set(origin, pending);
    }
    return pending;
  };

  return {
    async check(target: Target): Promise<void> {
      const groups = await load(target.url.origin);
      if (!groups) {
        unavailable = true;
        return;
      }
      const decision = evaluate(groups, `${target.url.pathname}${target.url.search}`);
      if (!decision.allowed) {
        // The agent name is one of ours; the rule text is the site's, so it goes in the framed detail.
        throw new Refusal(`site opts out of AI agents (User-agent: ${decision.agent})`, "robots", decision.rule);
      }
    },
    verdict(): RobotsVerdict {
      return unavailable ? "unavailable" : "allowed";
    },
  };
}
