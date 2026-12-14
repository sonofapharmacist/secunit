import { describe, expect, test } from "bun:test";
import { evaluate, parseRobots, type Groups } from "../src/robots";

// The patterns stored for one agent, or [] when the agent has no group.
const patternsFor = (groups: Groups, agent: string): string[] => (groups.get(agent) ?? []).map((rule) => rule.pattern);

describe("parseRobots strips comments in linear time", () => {
  test("a rule line with many # before a U+2028 is fast and parses the rule", () => {
    // `.` cannot match U+2028, so `#.*$` retried from every # and ran quadratic in the hash run.
    const text = `User-agent: ClaudeBot\nDisallow: /x #${"#".repeat(1_000_000)}\u2028`;
    const started = performance.now();
    const groups = parseRobots(text);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    expect(patternsFor(groups, "claudebot")).toEqual(["/x"]);
    expect(evaluate(groups, "/x").allowed).toBe(false);
  });

  test("the comment runs to the end of the line, U+2028 and U+2029 included", () => {
    const groups = parseRobots(
      "User-agent: ClaudeBot\nDisallow: /x # note \u2028 more \u2029 still comment\nAllow: /y # ok",
    );
    expect(patternsFor(groups, "claudebot")).toEqual(["/x", "/y"]);
    expect(evaluate(groups, "/y").allowed).toBe(true);
  });

  test("a # inside the value starts the comment, as before", () => {
    const groups = parseRobots("User-agent: ClaudeBot\nDisallow: /x#y");
    expect(patternsFor(groups, "claudebot")).toEqual(["/x"]);
  });
});

describe("parseRobots stores rules only for the AI agents, once per group", () => {
  test("an agent repeated in one group gets each rule only once", () => {
    const groups = parseRobots(
      "User-agent: ClaudeBot\nUser-agent: claudebot\nUser-agent: CLAUDEBOT/2.0\nDisallow: /a\nAllow: /b",
    );
    expect(patternsFor(groups, "claudebot")).toEqual(["/a", "/b"]);
  });

  test("no rule is stored for an agent outside AI_AGENTS", () => {
    const groups = parseRobots("User-agent: *\nDisallow: /a\nUser-agent: GPTBot\nDisallow: /b");
    expect([...groups.keys()]).toEqual([]);
    expect(evaluate(groups, "/a").allowed).toBe(true);
  });

  test("an AI agent listed among other agents still gets the group's rules", () => {
    const groups = parseRobots("User-agent: *\nUser-agent: Claude-User\nUser-agent: Googlebot\nDisallow: /a");
    expect(patternsFor(groups, "claude-user")).toEqual(["/a"]);
    expect(evaluate(groups, "/a").allowed).toBe(false);
  });

  test("both AI agents, each repeated, get the rule once each", () => {
    const groups = parseRobots(
      "User-agent: Claude-User\nUser-agent: ClaudeBot\nUser-agent: claude-user\nUser-agent: claudebot\nDisallow: /a",
    );
    expect(patternsFor(groups, "claude-user")).toEqual(["/a"]);
    expect(patternsFor(groups, "claudebot")).toEqual(["/a"]);
  });

  test("groups for the same agent still merge", () => {
    const groups = parseRobots("User-agent: ClaudeBot\nDisallow: /a\n\nUser-agent: ClaudeBot\nDisallow: /b");
    expect(patternsFor(groups, "claudebot")).toEqual(["/a", "/b"]);
  });

  test("a group naming an AI agent with no rules still appears with an empty array", () => {
    const groups = parseRobots("User-agent: Claude-User\n");
    expect(groups.has("claude-user")).toBe(true);
    expect(patternsFor(groups, "claude-user")).toEqual([]);
    expect(evaluate(groups, "/anything").allowed).toBe(true);
  });

  test("a non-AI group's rules do not leak into a later AI group", () => {
    const groups = parseRobots("User-agent: *\nDisallow: /a\nUser-agent: ClaudeBot\nDisallow: /b");
    expect(patternsFor(groups, "claudebot")).toEqual(["/b"]);
    expect(evaluate(groups, "/a").allowed).toBe(true);
    expect(evaluate(groups, "/b").allowed).toBe(false);
  });
});

describe("parseRobots stays linear on a hostile 512 KiB robots.txt", () => {
  test("repeated agent lines do not multiply the stored rules", () => {
    const agentLine = "User-agent: ClaudeBot\n";
    const ruleCount = 10_000;
    const ruleBytes = Array.from({ length: ruleCount }, (_, i) => `Disallow: /p${i}\n`).reduce(
      (total, line) => total + line.length,
      0,
    );
    // Fill the rest of the 512 KiB budget with repeats of the same agent line.
    const text =
      agentLine.repeat(Math.floor(((512 << 10) - ruleBytes) / agentLine.length)) +
      Array.from({ length: ruleCount }, (_, i) => `Disallow: /p${i}\n`).join("");
    const started = performance.now();
    const groups = parseRobots(text);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    const total = [...groups.values()].reduce((sum, rules) => sum + rules.length, 0);
    expect(total).toBeLessThanOrEqual(ruleCount * 2);
    expect(total).toBe(ruleCount); // the agent is repeated, but each rule is stored once
  });

  test("a million-hash comment line at the 512 KiB edge is still fast", () => {
    const agentLine = "User-agent: ClaudeBot\n";
    const text = agentLine.repeat(Math.floor(((512 << 10) - 32) / agentLine.length)) + "Disallow: /x #" + "#".repeat(31) + "\u2028";
    expect(text.length).toBeLessThanOrEqual(512 << 10);
    const started = performance.now();
    const groups = parseRobots(text);
    const elapsedMs = performance.now() - started;
    expect(elapsedMs).toBeLessThan(500);
    expect(patternsFor(groups, "claudebot")).toEqual(["/x"]);
  });
});
