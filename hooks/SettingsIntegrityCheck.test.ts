import { describe, expect, test } from "bun:test"
import { leakedKeyNames } from "./SettingsIntegrityCheck.hook"

describe("leakedKeyNames", () => {
  test("flags provider keys and tokens, sorted", () => {
    expect(leakedKeyNames({ OPENROUTER_API_KEY: "x", FORGEJO_TOKEN: "y", PATH: "/bin" })).toEqual(["FORGEJO_TOKEN", "OPENROUTER_API_KEY"])
  })

  test("ignores empty values and Claude Code's own CLAUDE_CODE_* tokens", () => {
    expect(leakedKeyNames({ GEMINI_API_KEY: " ", CLAUDE_CODE_OAUTH_TOKEN: "t", CLAUDE_CODE_MESSAGING_TOKEN: "m" })).toEqual([])
  })

  test("Anthropic credential is exempt only when a backend wrapper set ANTHROPIC_BASE_URL", () => {
    expect(leakedKeyNames({ ANTHROPIC_API_KEY: "k" })).toEqual(["ANTHROPIC_API_KEY"])
    expect(leakedKeyNames({ ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "o", ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic" })).toEqual([])
  })
})
