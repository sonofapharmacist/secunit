import { test, expect } from "bun:test";
import { applyPatch } from "../src/patch";

test("add member", () => {
  expect(applyPatch({ a: 1 }, [{ op: "add", path: "/b", value: 2 }])).toEqual({ a: 1, b: 2 });
});
