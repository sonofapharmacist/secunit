import { describe, expect, test } from "bun:test"
import { chunkDiff, extractFilePath } from "./diff-chunker"

const file = (path: string, bodyChars: number) => `diff --git a/${path} b/${path}\n+${"x".repeat(bodyChars)}\n`

describe("chunkDiff", () => {
  test("packs small files, code first, never splitting a file", () => {
    const diff = file("docs/a.md", 10) + file("src/b.ts", 10) + file("src/c.ts", 10)
    const r = chunkDiff(diff, 1000, 12, 10_000)
    expect(r.chunks).toHaveLength(1)
    expect(r.chunks[0].files).toEqual(["src/b.ts", "src/c.ts", "docs/a.md"])
    expect(r.skippedFiles).toEqual([])
    expect(r.oversizedFiles).toEqual([])
  })

  test("a single file over maxFileChars is reported as oversized and sent nowhere", () => {
    const huge = file("plugins/plugin-directory-cache-v2.json", 500)
    const diff = file("src/b.ts", 10) + huge
    const r = chunkDiff(diff, 100, 12, 200)
    expect(r.chunks.flatMap((c) => c.files)).toEqual(["src/b.ts"])
    expect(r.oversizedFiles).toEqual([`plugins/plugin-directory-cache-v2.json (${huge.length} chars)`])
    expect(r.chunks.some((c) => c.text.includes("plugin-directory-cache"))).toBe(false)
  })

  test("a file between maxChunkChars and maxFileChars still gets its own whole chunk (ISC-4)", () => {
    const r = chunkDiff(file("src/a.ts", 10) + file("data/big.json", 150), 100, 12, 200)
    expect(r.chunks.map((c) => c.files)).toEqual([["src/a.ts"], ["data/big.json"]])
    expect(r.oversizedFiles).toEqual([])
  })

  test("oversized files don't consume chunk slots; the ceiling still skips lowest priority", () => {
    const diff = file("src/a.ts", 90) + file("src/b.ts", 90) + file("gen/huge.json", 500) + file("docs/c.md", 90)
    const r = chunkDiff(diff, 100, 2, 200)
    expect(r.chunks.map((c) => c.files)).toEqual([["src/a.ts"], ["src/b.ts"]])
    expect(r.skippedFiles).toEqual(["docs/c.md"])
    expect(r.oversizedFiles).toHaveLength(1)
  })
})

describe("extractFilePath", () => {
  test("parses the header, falls back to the raw line", () => {
    expect(extractFilePath("diff --git a/x/y.ts b/x/y.ts\n+1")).toBe("x/y.ts")
    expect(extractFilePath("Binary files differ")).toBe("Binary files differ")
  })
})
