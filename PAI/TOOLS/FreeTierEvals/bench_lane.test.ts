import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { parsePlan, presetNames, windowProblem } from "./bench_lane";

const presets = ["a", "b"];
describe("parsePlan", () => {
  test("accepts a valid plan", () => {
    expect(parsePlan('[{"models":["a","b"],"lanes":[["x"],["y","z"]]}]', presets)).toHaveLength(1);
  });
  test.each([
    ["[]", "non-empty"],
    ['[{"models":[],"lanes":[["x"]]}]', "no models"],
    ['[{"models":["zz"],"lanes":[["x"]]}]', "not a section"],
    ['[{"models":["a"],"lanes":[[]]}]', "at least one command"],
    ['[{"models":["a"],"lanes":[[" "]]}]', "at least one command"],
  ])("rejects %s", (raw, msg) => { expect(() => parsePlan(raw, presets)).toThrow(msg); });
});

describe("windowProblem", () => {
  const at = (h: number, m = 0) => new Date(2026, 11, 19, h, m);
  test("a daytime run fits", () => expect(windowProblem(at(10), 5)).toBeNull());
  test("a run ending exactly at the limit fits", () => expect(windowProblem(at(20), 3)).toBeNull());
  test("a run past the limit is refused", () => expect(windowProblem(at(20, 1), 3)).toContain("night lane"));
  test("a start inside the night lane is refused", () => expect(windowProblem(at(2), 1)).toContain("night lane"));
  test("missing --hours is refused", () => expect(windowProblem(at(10), NaN)).toContain("--hours"));
});

test("every bench_lane.ini section names a model file", () => {
  const ini = readFileSync(join(import.meta.dir, "bench_lane.ini"), "utf-8");
  const names = presetNames(ini);
  expect(names).toContain("qwen3_next_80b_a3b");
  expect(names).not.toContain("*");
  expect(ini.match(/^model = \S+\.gguf$/gm)).toHaveLength(names.length);
});
