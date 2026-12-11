import { test, expect } from "bun:test";
import { lintContent, type Issue } from "./IsaLint.ts";

const F = "MEMORY/WORK/sample/ISA.md";

// Build frontmatter from the given lines, closed by a second `---`.
function fm(...lines: string[]): string {
  return `---\n${lines.join("\n")}\n---\nbody text\n`;
}

function msgs(issues: Issue[]): string[] {
  return issues.map((i) => i.msg);
}

test("clean frontmatter passes", () => {
  expect(lintContent(F, fm("phase: build"))).toEqual([]);
});

test("inline YAML comment after phase is stripped (matches PhaseTransitionGuard)", () => {
  // The guard's /^phase:\s*(\S+)/m reads "build"; the linter must agree.
  expect(lintContent(F, fm("phase: build # resumed"))).toEqual([]);
});

test("unknown phase still fails when a trailing comment is stripped", () => {
  const issues = lintContent(F, fm("phase: bogus # x"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe('unknown phase value: "bogus"');
});

test("# without preceding whitespace is not a comment", () => {
  const issues = lintContent(F, fm("phase: build#x"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe('unknown phase value: "build#x"');
});

test("comment strip does not mask an internal # before a real comment", () => {
  const issues = lintContent(F, fm("phase: build#x # y"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe('unknown phase value: "build#x"');
});

test("double-quoted value keeps the closing quote when a comment follows", () => {
  expect(lintContent(F, fm('phase: "build" # resumed'))).toEqual([]);
});

test("single-quoted value keeps the closing quote when a comment follows", () => {
  expect(lintContent(F, fm("phase: 'build' # resumed"))).toEqual([]);
});

test("# inside quotes is preserved when a comment follows the closing quote", () => {
  const issues = lintContent(F, fm('phase: "build # x" # resumed'));
  expect(issues).toHaveLength(1);
  // The message reports the value as read (quotes intact, comment stripped).
  expect(issues[0].msg).toBe('unknown phase value: ""build # x""');
});

test("quoted value with no comment after the closing quote still gets the bare strip", () => {
  // Per the spec, keep-up-to-closing-quote only applies when the closing quote
  // is followed by whitespace + `#`; otherwise the \s+#.*$ strip applies.
  expect(lintContent(F, fm('phase: "build # x"'))).toEqual([]);
});

test("comment on progress is stripped before the N/M check", () => {
  expect(lintContent(F, fm("phase: build", "progress: 3/5 # two more to go"))).toEqual([]);
});

test("progress N>M still fails when a trailing comment is stripped", () => {
  const issues = lintContent(F, fm("phase: build", "progress: 5/4 # x"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe('progress N>M: "5/4"');
});

test("non-N/M progress still fails when a trailing comment is stripped", () => {
  const issues = lintContent(F, fm("phase: build", "progress: abc # x"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe('progress not N/M: "abc"');
});

test("duplicate phase keys are still detected on stripped values", () => {
  const issues = lintContent(F, fm("phase: bogus # a", "phase: fake # b"));
  expect(issues).toHaveLength(3);
  expect(issues[0].msg).toBe("duplicate `phase:` keys (2): bogus , fake — the audiobookify bug");
  expect(issues[1].msg).toBe('unknown phase value: "bogus"');
  expect(issues[2].msg).toBe('unknown phase value: "fake"');
});

test("duplicate progress keys are still detected", () => {
  const issues = lintContent(F, fm("phase: build", "progress: 1/2", "progress: 3/4 # c"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe("duplicate `progress:` keys (2)");
});

test("missing phase key is still reported", () => {
  const issues = lintContent(F, fm("progress: 1/2"));
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe("no `phase:` key in frontmatter");
});

test("open-but-unclosed frontmatter fails", () => {
  const issues = lintContent(F, "---\nphase: build # x\n");
  expect(issues).toHaveLength(1);
  expect(issues[0].msg).toBe("opens `---` but never closes the frontmatter block");
});

test("no frontmatter at all is a note, not a failure", () => {
  const issues = lintContent(F, "# Ad-hoc ISA\nno frontmatter here\n");
  expect(issues).toHaveLength(1);
  expect(issues[0].note).toBeTrue();
  expect(issues[0].msg).toBe("no frontmatter — untracked by phase sweeps (legacy format)");
});
