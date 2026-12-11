import { describe, expect, test } from "bun:test";
import { assemble, deterministicFields, missingFields, parseNote, verifyModelOutput, bodyDate, markDraftQuality } from "./FrontmatterBackfill";

describe("markDraftQuality", () => {
  test("marks model-set quality only", () => {
    expect(markDraftQuality("---\nquality: 7\n---\n", "kat")).toBe("---\nquality: 7\nquality_source: kat-draft\n---\n");
    expect(markDraftQuality("---\nquality: 7\n---\n", undefined)).toBe("---\nquality: 7\n---\n");
  });
});

const noGit = { first: null, last: null };

describe("parseNote / missingFields", () => {
  test("no frontmatter: everything missing", () => {
    expect(missingFields(parseNote("# T\nbody\n"))).toEqual(["title", "type", "tags", "created", "updated", "quality"]);
  });
  test("block-list tags count as missing (the validator reads `tags:` as empty)", () => {
    const p = parseNote("---\ntitle: X\ntags:\n  - a\n  - b\n---\nbody");
    expect(p.blockTags?.tags).toEqual(["a", "b"]);
    expect(missingFields(p)).toContain("tags");
  });
  test("out-of-range quality counts as missing", () => {
    expect(missingFields(parseNote("---\nquality: 11\n---\n"))).toContain("quality");
  });
});

describe("deterministicFields", () => {
  test("body Date beats git; title from H1 is quoted and escaped", () => {
    const p = parseNote('# Say "hi"\n\n**Date:** 2026-05-27 | **Updated:** 2026-06-02\n');
    const f = deterministicFields(p, { first: "2026-01-01", last: "2026-09-09" });
    expect(f.title.value).toBe('"Say \\"hi\\""');
    expect(f.created).toEqual({ value: "2026-05-27", source: "body.Date" });
    expect(f.updated).toEqual({ value: "2026-06-02", source: "body.Updated" });
    expect(f.type.value).toBe("research");
  });
  test("falls back to git dates", () => {
    const f = deterministicFields(parseNote("# T\n"), { first: "2026-01-01", last: "2026-09-09" });
    expect(f.created.source).toBe("git.first");
    expect(f.updated.source).toBe("git.last");
  });
  test("fields already present are left alone", () => {
    const f = deterministicFields(parseNote("---\ntitle: X\ntype: research\ncreated: 2026-01-01\n---\n# Y\n"), noGit);
    expect(f.title).toBeUndefined();
    expect(f.type).toBeUndefined();
    expect(f.updated).toEqual({ value: "2026-01-01", source: "fm.created" });
  });
  test("bodyDate only looks near the top", () => {
    expect(bodyDate("x".repeat(3000) + "**Date:** 2026-01-01", "Date")).toBeNull();
  });
});

describe("verifyModelOutput", () => {
  const vocab = new Set(["agents", "local-llm", "gguf"]);
  test("drops out-of-vocabulary tags and records them", () => {
    const v = verifyModelOutput('{"tags":["Agents","local-llm","made-up"],"quality":7}', vocab, true);
    expect(v).toEqual({ ok: true, tags: ["agents", "local-llm"], dropped: ["made-up"], quality: 7 });
  });
  test("rejects when fewer than 2 in-vocabulary tags survive", () => {
    expect(verifyModelOutput('{"tags":["agents","nope"],"quality":7}', vocab, true).ok).toBe(false);
  });
  test("a quality-only note isn't rejected for having too few vocabulary tags (pagel-genealogy-hagenow, 2026-10-17)", () => {
    const v = verifyModelOutput('{"tags":["genealogy","nope"],"quality":6}', vocab, false);
    expect(v).toEqual({ ok: true, tags: [], dropped: ["genealogy", "nope"], quality: 6 });
    expect(verifyModelOutput('{"tags":[],"quality":12}', vocab, false).ok).toBe(false);
  });
  test("rejects bad quality and bad JSON", () => {
    expect(verifyModelOutput('{"tags":["agents","gguf"],"quality":7.5}', vocab, true).ok).toBe(false);
    expect(verifyModelOutput("```json\n{}\n```", vocab, true).ok).toBe(false);
  });
});

describe("assemble", () => {
  test("new block for a note without frontmatter; body preserved", () => {
    const p = parseNote("# T\nbody\n");
    const out = assemble(p, { title: { value: '"T"', source: "h1" }, type: { value: "research", source: "directory" } });
    expect(out).toBe('---\ntitle: "T"\ntype: research\n---\n\n# T\nbody\n');
  });
  test("block tags replaced in place, other lines untouched, missing fields appended", () => {
    const p = parseNote("---\ntitle: X\ntags:\n  - a\n  - b\nsource: y\n---\nbody");
    const out = assemble(p, { tags: { value: "[a, b]", source: "block-list" }, quality: { value: "6", source: "kat" } });
    expect(out).toBe("---\ntitle: X\ntags: [a, b]\nsource: y\nquality: 6\n---\nbody");
    expect(parseNote(out).body).toBe("body");
    expect(missingFields(parseNote(out))).toEqual(["type", "created", "updated"]);
  });
  test("an empty existing key is overwritten, not duplicated", () => {
    const out = assemble(parseNote("---\ntitle:\n---\nb"), { title: { value: '"T"', source: "h1" } });
    expect(out).toBe('---\ntitle: "T"\n---\nb');
  });
});
