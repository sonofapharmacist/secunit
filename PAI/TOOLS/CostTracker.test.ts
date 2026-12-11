import { describe, expect, test } from "bun:test";
import { isCommentLine, keysToPost } from "./CostTracker";

const H = 3600 * 1000;

describe("keysToPost", () => {
  test("first alert posts every key", () => {
    expect(keysToPost(["new-call-sites", "bypass-call-sites"], null, 0)).toEqual(["new-call-sites", "bypass-call-sites"]);
  });

  test("the same condition an hour later is not re-sent", () => {
    const last = { ts: 0, keys: ["new-call-sites", "bypass-call-sites"] as const };
    expect(keysToPost(["new-call-sites", "bypass-call-sites"], { ...last, keys: [...last.keys] }, 1 * H)).toEqual([]);
  });

  test("a new key inside 24h posts only the new key", () => {
    expect(keysToPost(["bypass-call-sites", "api-spend"], { ts: 0, keys: ["bypass-call-sites"] }, 2 * H)).toEqual(["api-spend"]);
  });

  test("after 24h the standing condition posts again", () => {
    expect(keysToPost(["bypass-call-sites"], { ts: 0, keys: ["bypass-call-sites"] }, 24 * H)).toEqual(["bypass-call-sites"]);
  });
});

describe("isCommentLine", () => {
  test("comment-only lines are not call sites", () => {
    expect(isCommentLine(" * Calls Inference.ts as a subprocess (never imports @anthropic-ai/sdk).")).toBe(true);
    expect(isCommentLine("// uses @anthropic-ai/sdk")).toBe(true);
    expect(isCommentLine("# POST https://api.anthropic.com/v1/messages")).toBe(true);
  });
  test("code lines and shebangs are still scanned", () => {
    expect(isCommentLine(`import Anthropic from "@anthropic-ai/sdk";`)).toBe(false);
    expect(isCommentLine(`spawnSync("claude", ["-p", "--bare"])`)).toBe(false);
    expect(isCommentLine("#!/usr/bin/env bun")).toBe(false);
  });
});
