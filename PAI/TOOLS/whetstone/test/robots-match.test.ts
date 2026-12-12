import { describe, expect, test } from "bun:test";
import { evaluate, parseRobots } from "../src/robots";

// A single ClaudeBot Disallow rule: true means the pattern matched the path (and so the path is refused).
// Only one rule per group, so "longest match wins" can't intervene.
const matches = (pattern: string, path: string) =>
  !evaluate(parseRobots(`User-agent: ClaudeBot\nDisallow: ${pattern}`), path).allowed;

describe("pattern matching semantics (RFC 9309)", () => {
  test("matches from the start of the path; without a trailing $ it is a prefix match", () => {
    expect(matches("/priv", "/private/x")).toBe(true);
    expect(matches("/priv", "/priv")).toBe(true);
    expect(matches("/a", "/ab")).toBe(true); // prefix
    expect(matches("/priv", "/public")).toBe(false); // must start at index 0
    expect(matches("/", "/anything")).toBe(true);
    expect(matches("/x", "/y/x")).toBe(false); // not a substring match
  });

  test("* matches any run of characters, including an empty one", () => {
    expect(matches("/*", "/anything/deep")).toBe(true);
    expect(matches("/a*b", "/ab")).toBe(true); // empty run
    expect(matches("/a*b", "/aXYZb")).toBe(true);
    expect(matches("/*pdf", "/pdf")).toBe(true); // empty run right after the star
    expect(matches("*.pdf", "/x.pdf")).toBe(true);
    expect(matches("/a*b*c", "/abc")).toBe(true); // several empty runs
  });

  test("a trailing $ anchors the end of the pattern", () => {
    expect(matches("/*$", "/x")).toBe(true);
    expect(matches("/*.pdf$", "/docs/x.pdf")).toBe(true);
    expect(matches("/*.pdf$", "/docs/x.pdf?x=1")).toBe(false); // anchored, query breaks it
    expect(matches("/*.pdf", "/docs/x.pdf?x=1")).toBe(true); // unanchored prefix still matches
  });

  test("pieces must not overlap", () => {
    expect(matches("/ab*ab$", "/ab")).toBe(false); // the second "ab" would have to overlap the first
    expect(matches("/ab*ab$", "/abab")).toBe(true);
    expect(matches("a*a", "a")).toBe(false); // needs two a's
    expect(matches("a*a", "aa")).toBe(true);
  });

  test("a $ anywhere except the end is literal", () => {
    expect(matches("/a$b", "/a$b")).toBe(true);
    expect(matches("/a$b", "/a$b/x")).toBe(true); // not anchored, so prefix
    expect(matches("/a$b$", "/a$b")).toBe(true); // trailing $ anchors
    expect(matches("/a$b$", "/a$b/x")).toBe(false);
  });

  test("every other metacharacter is literal", () => {
    expect(matches("/a.b", "/a.b")).toBe(true);
    expect(matches("/a.b", "/aXb")).toBe(false); // . is not a wildcard
    expect(matches("/a?b", "/a?b")).toBe(true);
    expect(matches("/a?b", "/aXb")).toBe(false);
    expect(matches("/a+b", "/a+b")).toBe(true);
    expect(matches("/(x", "/(x")).toBe(true);
    expect(matches("/[x", "/[x")).toBe(true);
    expect(matches("/*.pdf", "/xXpdf")).toBe(false); // . literal even with a * around
  });

  test("patterns with many stars are honored in full, not capped or truncated", () => {
    // Eight stars, eight literal "a" pieces: needs eight a's in order.
    expect(matches("a*a*a*a*a*a*a*a", "aaaaaaaa")).toBe(true);
    expect(matches("a*a*a*a*a*a*a*a", "abababab")).toBe(false); // only four a's available
    expect(matches("*a*a*a*a*a*a*a*a", "xa")).toBe(false); // two a's isn't enough for eight pieces
    expect(matches("*a*a*a*a*a*a*a*a", "xaaaaaaaa")).toBe(true); // leading star lifts the start anchor
  });
});

describe("pattern matching stays fast on hostile input", () => {
  test("a 7-or-more-star non-matching pattern against a long path is well under 500 ms", () => {
    // Eight stars. The old backtracking regex spent combinatorial time here; this must be fast.
    const pattern = "*a*a*a*a*a*a*a*a$";
    const path = `${"a".repeat(200)}b`;
    const started = performance.now();
    const matched = matches(pattern, path);
    const elapsedMs = performance.now() - started;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(500);
  });

  test("many stars with a long matching path is also fast", () => {
    const pattern = "*a*a*a*a*a*a*a*a";
    const path = "a".repeat(500);
    const started = performance.now();
    const matched = matches(pattern, path);
    const elapsedMs = performance.now() - started;
    expect(matched).toBe(true);
    expect(elapsedMs).toBeLessThan(500);
  });
});
