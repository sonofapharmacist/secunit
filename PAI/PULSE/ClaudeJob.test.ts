import { describe, expect, test } from "bun:test"
import { claudeJobArgs, claudeJobEnv } from "./claude-job"

describe("unattended claude jobs (SDR-security-pipeline F4)", () => {
  test("no MCP servers and no built-in tools", () => {
    const a = claudeJobArgs("sonnet")
    expect(a).toContain("--strict-mcp-config")
    expect(a[a.indexOf("--mcp-config") + 1]).toBe('{"mcpServers":{}}')
    expect(a[a.indexOf("--tools") + 1]).toBe("")
    expect(a).not.toContain("--bare")
  })
  test("claude.ai connectors off; API-key auth stripped so billing stays on the subscription", () => {
    const e = claudeJobEnv({ HOME: "/h", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", PATH: "/bin" })
    expect(e.ENABLE_CLAUDEAI_MCP_SERVERS).toBe("false")
    expect(e.ANTHROPIC_API_KEY).toBeUndefined()
    expect(e.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(e.PATH).toBe("/bin")
  })
})
