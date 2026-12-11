import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import { finishReasonOf, streamVerdict } from "./lib/stream-verdict"

describe("streamVerdict", () => {
  test("content with a normal stop is success", () => {
    expect(streamVerdict({ sawDone: true, accumulated: "findings…", finishReason: "stop" })).toEqual({ verdict: "success" })
  })
  test("[DONE] with no content is an error, not success (the 2026-10-04 audit bug)", () => {
    const v = streamVerdict({ sawDone: true, accumulated: "", finishReason: "length" })
    expect(v.verdict).toBe("error")
    expect(v.verdict === "error" && v.reason).toContain("raise --max-tokens")
  })
  test("whitespace-only content counts as empty", () => {
    expect(streamVerdict({ sawDone: true, accumulated: " \n ", finishReason: "stop" }).verdict).toBe("error")
  })
  test("content cut off at the token limit is an error: a partial audit must not read as complete", () => {
    const v = streamVerdict({ sawDone: true, accumulated: "## 1. first finding", finishReason: "length" })
    expect(v.verdict === "error" && v.reason).toContain("truncated")
  })
  test("finish_reason is read from a chunk's first choice", () => {
    expect(finishReasonOf({ choices: [{ delta: { content: "" }, finish_reason: "length" }] })).toBe("length")
    expect(finishReasonOf({ choices: [{ delta: { content: "x" }, finish_reason: null }] })).toBeNull()
    expect(finishReasonOf({ usage: {} })).toBeNull()
  })
})

// End to end: AnvilProgress against a local stub that replays the empty, budget-exhausted stream.
describe("AnvilProgress end to end (stubbed endpoint)", () => {
  const home = mkdtempSync(join(tmpdir(), "anvil-home-"))
  afterAll(() => rmSync(home, { recursive: true, force: true }))
  const sse = (chunks: object[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n"
  const chunk = (content: string, finish: string | null) => ({ choices: [{ index: 0, delta: { content, role: "assistant" }, finish_reason: finish }] })

  async function runAgainst(body: string): Promise<{ code: number; line: any; final: string }> {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(body, { headers: { "Content-Type": "text/event-stream" } }) })
    try {
      const proc = Bun.spawn(["bun", join(import.meta.dir, "AnvilProgress.ts"), "--slug", "stream-verdict-test", "--model", "kimi-test", "--timeout-ms", "20000", "--prompt", "prompt"], {
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
        env: { PATH: process.env.PATH ?? "", HOME: home, MOONSHOT_BASE_URL: `http://127.0.0.1:${server.port}/v1`, MOONSHOT_API_KEY: "test-key" },
      })
      const out = await new Response(proc.stdout).text()
      const code = await proc.exited
      const line = JSON.parse(out.trim().split("\n").pop()!)
      return { code, line, final: readFileSync(line.final_file, "utf-8") }
    } finally { server.stop(true) }
  }

  test("empty content + finish_reason=length → verdict error, exit 1", async () => {
    const r = await runAgainst(sse([chunk("", null), chunk("", "length")]))
    expect(r.code).toBe(1)
    expect(r.line.verdict).toBe("error")
    expect(r.line.reason).toContain("raise --max-tokens")
  }, 30_000)

  test("real content + stop → success, exit 0, content in the final file", async () => {
    const r = await runAgainst(sse([chunk("No defects found.", null), chunk("", "stop")]))
    expect(r.code).toBe(0)
    expect(r.line.verdict).toBe("success")
    expect(r.final).toBe("No defects found.")
  }, 30_000)

  test("truncated content → error, but the partial text is kept in the final file", async () => {
    const r = await runAgainst(sse([chunk("## 1. HIGH partial", null), chunk("", "length")]))
    expect(r.code).toBe(1)
    expect(r.line.reason).toContain("truncated")
    expect(r.final).toBe("## 1. HIGH partial")
  }, 30_000)
})
