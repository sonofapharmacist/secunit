// Unattended `claude --print` job launch settings. No dependencies, so tests can import it directly.

/** argv for an unattended `claude --print` job. Exported for tests. */
export function claudeJobArgs(model: string): string[] {
  return [
    "--print",
    "--model", model,
    "--tools", "",
    "--output-format", "text",
    "--setting-sources", "",
    "--system-prompt", "",
    // SDR-security-pipeline F4: unattended jobs get no MCP servers and no claude.ai connectors (Gmail,
    // Drive, Calendar…). With --tools '' those connectors were the only tools such a job had, and nobody
    // is present to answer an approval prompt. A job that needs a connector must be redesigned, not opted in.
    "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  ]
}

/** env for an unattended `claude` job: subscription billing, no connectors. Exported for tests. */
export function claudeJobEnv(base: Record<string, string | undefined>): Record<string, string> {
  const env = { ...base, HOME: base.HOME ?? "", ENABLE_CLAUDEAI_MCP_SERVERS: "false" } as Record<string, string>
  delete env.ANTHROPIC_API_KEY
  delete env.ANTHROPIC_AUTH_TOKEN // outranks CLAUDE_CODE_OAUTH_TOKEN too (CLAUDE.md "Never use --bare")
  return env
}
