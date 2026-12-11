import { describe, expect, test } from "bun:test"
import { redactSecrets as r } from "./redact-secrets"

// Fake tokens built at runtime so the fixtures don't look like secrets to the commit scanner.
const fake = (prefix: string, n = 24) => prefix + "Ab3".repeat(Math.ceil(n / 3)).slice(0, n)

describe("redactSecrets", () => {
  test("headers keep their name and scheme", () => {
    expect(r(`curl -H "Authorization: Bearer ${fake("tok")}" https://x`)).toBe(`curl -H "Authorization: Bearer [REDACTED]" https://x`)
    expect(r(`curl -H 'x-api-key: ${fake("k")}' https://x`)).toBe(`curl -H 'x-api-key: [REDACTED]' https://x`)
  })
  test("assignments, query params and flags", () => {
    expect(r(`OPENROUTER_API_KEY=${fake("v")} bun x.ts`)).toBe(`OPENROUTER_API_KEY=[REDACTED] bun x.ts`)
    expect(r(`curl "https://h/api?api_key=${fake("v")}&q=1"`)).toBe(`curl "https://h/api?api_key=[REDACTED]&q=1"`)
    expect(r(`mysql --password=hunter2 -h db`)).toBe(`mysql --password=[REDACTED] -h db`)
    expect(r(`tool --token '${fake("v")}'`)).toBe(`tool --token '[REDACTED]'`)
  })
  test("URL credentials and curl -u", () => {
    expect(r(`git clone https://gp:${fake("p")}@forge.example/repo`)).toBe(`git clone https://gp:[REDACTED]@forge.example/repo`)
    expect(r(`curl -u admin:hunter2 http://h`)).toBe(`curl -u admin:[REDACTED] http://h`)
  })
  test("known token shapes anywhere", () => {
    expect(r(`echo ${fake("sk-ant-", 40)}`)).toBe(`echo [REDACTED]`)
    expect(r(`gh auth ${fake("ghp_", 36)}`)).toBe(`gh auth [REDACTED]`)
    expect(r(`k=${fake("AKIA", 16).toUpperCase()}`)).toContain("[REDACTED]")
  })
  test("a private key block", () => {
    expect(r("-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----")).toBe("[REDACTED]")
  })
  test("ordinary commands are untouched, including variable references", () => {
    for (const c of [
      `systemctl --user restart pai-pulse.service`,
      `git add -A -- . ':!settings.json'`,
      `curl -H "Authorization: Bearer $TOKEN" https://x`,
      `export NTFY_TOKEN=$(passage show ntfy/token)`,
      `sed -i "s/^updated: .*/updated: $(date -u +%Y-%m-%dT%H:%M:%SZ)/" ISA.md`,
      `jq '.usage | {max_tokens=4, reasoning_tokens=9}'`,
      `ssh -o BatchMode=yes your-inference-host 'systemctl is-active llama-server'`,
    ]) expect(r(c)).toBe(c)
  })
})
