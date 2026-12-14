import { describe, expect, test } from "bun:test";
import { configChain, findTsc, judgeTypes, newErrors, parseTsc, projectDirs, unusable } from "./types";

const err = (line: number, msg = "'first' is possibly 'undefined'.", file = "src/robots.ts", code = "TS18048") => `${file}(${line},7): error ${code}: ${msg}`;

describe("parseTsc / newErrors", () => {
  test("reads located and project-level errors, ignores continuation lines", () => {
    const e = parseTsc([err(3), "  Type 'undefined' is not assignable to type 'string'.", "error TS2688: Cannot find type definition file for 'bun'."].join("\n"));
    expect(e.map((x) => [x.file, x.code])).toEqual([["src/robots.ts", "TS18048"], ["", "TS2688"]]);
  });
  test("an existing error that moved isn't new; a second copy of it is", () => {
    expect(newErrors(parseTsc(err(3)), parseTsc(err(40)))).toEqual([]);
    expect(newErrors(parseTsc(err(3)), parseTsc(err(3) + "\n" + err(9)))).toHaveLength(1);
    expect(newErrors(parseTsc(err(3)), parseTsc(err(3, "other")))).toHaveLength(1);
    expect(newErrors(parseTsc(err(3)), [])).toEqual([]);
  });
});

test("unusable: a run where tsc skipped type checking is no baseline", () => {
  const r = { status: 2, timedOut: false };
  expect(unusable(r, parseTsc(err(1)))).toBeNull();
  expect(unusable({ status: 0, timedOut: false }, [])).toBeNull();
  expect(unusable(r, parseTsc("error TS2688: Cannot find type definition file for 'bun'."))).toContain("TS2688");
  expect(unusable(r, parseTsc(err(1, "';' expected.", "a.ts", "TS1005")))).toContain("TS1005");
  expect(unusable(r, [])).toContain("exited 2");
  expect(unusable({ status: null, timedOut: true }, [])).toContain("timed out");
});

describe("projectDirs / findTsc", () => {
  const has = (...files: string[]) => (p: string) => files.includes(p);
  test("nearest tsconfig above each path, root for whole-repo tasks, install manifests ignored", () => {
    const h = has("a/pkg/tsconfig.json", "tsconfig.json");
    expect(projectDirs(["a/package.json", "tsconfig.json", "a/pkg/src/x.ts", "a/pkg/test/"], h)).toEqual(["a/pkg"]);
    expect(projectDirs(["b/y.ts"], h)).toEqual(["."]);
    expect(projectDirs(undefined, h)).toEqual(["."]);
    expect(projectDirs(["a/pkg"], h)).toEqual(["a/pkg"]);
    expect(projectDirs(["b/y.ts"], has())).toEqual([]);
  });
  test("a task across two projects checks both (50f54508)", () => {
    expect(projectDirs(["T/lib/x.ts", "T/whetstone/src/y.ts"], has("T/tsconfig.json", "T/whetstone/tsconfig.json"))).toEqual(["T", "T/whetstone"]);
  });
  test("tsc from the project or a parent", () => {
    expect(findTsc("a/pkg", has("a/node_modules/.bin/tsc"))).toBe("a/node_modules/.bin/tsc");
    expect(findTsc("a/pkg", has())).toBeNull();
  });
});

test("configChain follows relative extends, with or without .json, and survives loops and escapes (39354511)", () => {
  const files: Record<string, string> = {
    "a/tsconfig.json": `{ /* c */ "extends": ["../base", "@x/pkg", "../../out.json"], }`,
    "base.json": `{ "extends": "./a/tsconfig.json" }`,
  };
  expect(configChain("a", (p) => files[p] ?? null)).toEqual(["a/tsconfig.json", "base.json"]);
});

describe("judgeTypes", () => {
  const run = (over = {}) => ({ dir: "a", before: [], after: [], broke: null, ...over });
  test("a project that stops typechecking because of the patch fails (6f85b6d2)", () => {
    const r = judgeTypes([run({ broke: "tsc timed out" })], []);
    expect(r.ok).toBe(false);
    expect(r.fresh[0]).toContain("a: tsc timed out with this patch");
  });
  test("one bad project fails the task, and an unchecked one is named", () => {
    expect(judgeTypes([run(), run({ dir: "b", after: parseTsc(err(1)) })], [])).toMatchObject({ ok: false, detail: "1 new type error" });
    expect(judgeTypes([run({ before: parseTsc(err(1)), after: parseTsc(err(9)) })], [{ dir: "b", why: "TypeScript isn't installed" }]))
      .toEqual({ ok: true, detail: "ok (1 already there); not checked: b (TypeScript isn't installed)", fresh: [] });
  });
});
