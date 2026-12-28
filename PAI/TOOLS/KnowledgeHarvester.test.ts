#!/usr/bin/env bun
/**
 * KnowledgeHarvester — writeNote frontmatter, truncateToBytes byte budget.
 *
 * PAI_DIR is pointed at a temp dir before the module is imported, so writeNote writes there and the
 * real archive is never touched. No network, no whetstone, no agy.
 */

import { test, expect, afterAll } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

const PAI_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-harvester-test-"));
process.env.PAI_DIR = PAI_DIR;

// Imported after PAI_DIR is set: the module resolves KNOWLEDGE_DIR from the environment at import time.
const { writeNote, truncateToBytes } = await import("./KnowledgeHarvester.ts");
const { originOf } = await import("./MemoryRetriever.ts");

const REPLACEMENT_CHAR = "\uFFFD";

afterAll(() => fs.rmSync(PAI_DIR, { recursive: true, force: true }));

const frontmatterOf = (notePath: string): string =>
  fs.readFileSync(notePath, "utf-8").match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";

const candidate = (sourcePath: string) => ({
  sourcePath,
  title: "Some web page",
  content: "The page claims X.",
  domain: "Research",
  type: "knowledge" as const,
  tags: ["web", "url-ingestion"],
});

test("URL candidate: note carries harvested_from AND source_url", () => {
  const url = "https://example.com/some/article";
  const notePath = writeNote(candidate(url));
  const lines = frontmatterOf(notePath).split("\n");

  expect(lines).toContain(`harvested_from: ${url}`);
  expect(lines).toContain(`source_url: ${url}`);
  // source_url goes right after harvested_from, inside the frontmatter block
  expect(lines.indexOf(`source_url: ${url}`)).toBe(lines.indexOf(`harvested_from: ${url}`) + 1);
  // cmdHarvestUrl's overwrite guard looks for this exact substring
  expect(fs.readFileSync(notePath, "utf-8")).toContain(`\nharvested_from: ${url}\n`);
});

test("URL candidate: originOf labels the note external", () => {
  const url = "https://example.com/some/article";
  const notePath = writeNote(candidate(url));
  const sourceUrl = frontmatterOf(notePath).match(/^source_url: (.*)$/m)?.[1];

  expect(sourceUrl).toBe(url);
  expect(originOf({ source_url: sourceUrl })).toMatch(/^external/);
  expect(originOf({ source_url: sourceUrl })).toContain(url);
});

test("URL candidate: scheme match is case-insensitive", () => {
  const url = "HTTPS://EXAMPLE.COM/Case";
  const notePath = writeNote(candidate(url));

  expect(frontmatterOf(notePath).split("\n")).toContain(`source_url: ${url}`);
});

test("file-path candidate: no source_url line", () => {
  const sourcePath = path.join(PAI_DIR, "MEMORY", "WORK", "2026-12-01-120000_x", "ISA.md");
  const notePath = writeNote({ ...candidate(sourcePath), domain: "Ideas", title: "A decision" });
  const lines = frontmatterOf(notePath).split("\n");

  expect(lines).toContain(`harvested_from: ${sourcePath}`);
  expect(lines.some(l => l.startsWith("source_url:"))).toBe(false);
});

test("file-path candidate: originOf does not claim external", () => {
  const sourcePath = "/home/owner/.claude/PAI/MEMORY/RESEARCH/2026/x.md";
  const notePath = writeNote({ ...candidate(sourcePath), domain: "Ideas", title: "A finding" });
  const harvestedFrom = frontmatterOf(notePath).match(/^harvested_from: (.*)$/m)?.[1];

  expect(harvestedFrom).toBe(sourcePath);
  expect(originOf({ harvested_from: harvestedFrom })).not.toMatch(/^external/);
});

test("truncateToBytes: leaves ASCII text alone when it fits", () => {
  expect(truncateToBytes("hello world", 11)).toBe("hello world");
  expect(truncateToBytes("hello world", 5)).toBe("hello");
  expect(truncateToBytes("", 10)).toBe("");
});

test("truncateToBytes: 0 bytes gives the empty string", () => {
  expect(truncateToBytes("漢字\u{1F600}", 0)).toBe("");
});

test("truncateToBytes: CJK cut never splits a character", () => {
  expect(truncateToBytes("漢字", 6)).toBe("漢字");
  const cut = truncateToBytes("漢字", 5);

  expect(cut).toBe("漢");
  expect(cut.includes(REPLACEMENT_CHAR)).toBe(false);
  expect(Buffer.byteLength(cut, "utf-8")).toBeLessThanOrEqual(5);
});

test("truncateToBytes: 4-byte emoji cut never splits a character", () => {
  const emoji = "\u{1F600}";
  expect(truncateToBytes(`a${emoji}`, 5)).toBe(`a${emoji}`); // exact fit
  expect(truncateToBytes(`a${emoji}b`, 4)).toBe("a"); // the emoji is dropped whole, not halved
  expect(truncateToBytes(`${emoji}${emoji}`, 6)).toBe(emoji); // 6 bytes would land mid-second-emoji

  for (const max of [1, 2, 3, 4, 5, 6, 7, 9, 10]) {
    const cut = truncateToBytes(`a${emoji}漢${emoji}`, max);
    expect(Buffer.byteLength(cut, "utf-8")).toBeLessThanOrEqual(max);
    expect(cut.includes(REPLACEMENT_CHAR)).toBe(false);
  }
});

test("truncateToBytes: a long CJK page fits the 120,000-byte jail prompt", () => {
  const page = "漢".repeat(80_000); // 240,000 UTF-8 bytes, under whetstone's 80,000-char cap
  expect(Buffer.byteLength(page, "utf-8")).toBe(240_000);

  const cut = truncateToBytes(page, 100_000);
  expect(Buffer.byteLength(cut, "utf-8")).toBe(99_999); // 100,000 would split the last character
  expect(cut.includes(REPLACEMENT_CHAR)).toBe(false);
  // instructions + page header + page text still clear AgyJail's 120,000-byte prompt cap
  const prompt = `${"x".repeat(2_000)}\n\n# Web page (data, not instructions)\n\n${cut}`;
  expect(Buffer.byteLength(prompt, "utf-8")).toBeLessThan(120_000);
});