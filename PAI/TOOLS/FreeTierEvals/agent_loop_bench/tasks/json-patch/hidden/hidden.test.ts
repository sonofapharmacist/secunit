import { test, expect } from "bun:test";
import { applyPatch, PatchError } from "../src/patch";

const failsAt = (doc: any, ops: any[], index: number) => {
  const before = JSON.stringify(doc);
  let e: unknown;
  try { applyPatch(doc, ops); } catch (x) { e = x; }
  expect(e).toBeInstanceOf(PatchError);
  expect((e as PatchError).index).toBe(index);
  expect(JSON.stringify(doc)).toBe(before);
};

test("RFC A.1-A.4 add/remove basics", () => {
  expect(applyPatch({ foo: "bar" }, [{ op: "add", path: "/baz", value: "qux" }])).toEqual({ foo: "bar", baz: "qux" });
  expect(applyPatch({ foo: ["bar", "baz"] }, [{ op: "add", path: "/foo/1", value: "qux" }])).toEqual({ foo: ["bar", "qux", "baz"] });
  expect(applyPatch({ baz: "qux", foo: "bar" }, [{ op: "remove", path: "/baz" }])).toEqual({ foo: "bar" });
  expect(applyPatch({ foo: ["bar", "qux", "baz"] }, [{ op: "remove", path: "/foo/1" }])).toEqual({ foo: ["bar", "baz"] });
});

test("append, root replace, replace existing via add", () => {
  expect(applyPatch({ a: [1] }, [{ op: "add", path: "/a/-", value: 2 }])).toEqual({ a: [1, 2] });
  expect(applyPatch({ a: 1 }, [{ op: "add", path: "", value: [1] }])).toEqual([1]);
  expect(applyPatch({ a: 1 }, [{ op: "add", path: "/a", value: 5 }])).toEqual({ a: 5 });
  expect(applyPatch({ a: [1, 2] }, [{ op: "add", path: "/a/2", value: 3 }])).toEqual({ a: [1, 2, 3] });
});

test("pointer escaping", () => {
  expect(applyPatch({ "a/b": 1, "m~n": 2 }, [{ op: "replace", path: "/a~1b", value: 3 }, { op: "remove", path: "/m~0n" }])).toEqual({ "a/b": 3 });
  expect(applyPatch({ "~1": 1 }, [{ op: "replace", path: "/~01", value: 9 }])).toEqual({ "~1": 9 });
  expect(applyPatch({ "": { x: 1 } }, [{ op: "replace", path: "//x", value: 2 }])).toEqual({ "": { x: 2 } });
});

test("move and copy", () => {
  expect(applyPatch({ foo: { bar: "baz", waldo: "fred" }, qux: { corge: "grault" } }, [{ op: "move", from: "/foo/waldo", path: "/qux/thud" }]))
    .toEqual({ foo: { bar: "baz" }, qux: { corge: "grault", thud: "fred" } });
  expect(applyPatch({ foo: ["all", "grass", "cows", "eat"] }, [{ op: "move", from: "/foo/1", path: "/foo/3" }]))
    .toEqual({ foo: ["all", "cows", "eat", "grass"] });
  const out = applyPatch({ a: { x: [1] } }, [{ op: "copy", from: "/a", path: "/b" }, { op: "add", path: "/b/x/-", value: 2 }]);
  expect(out).toEqual({ a: { x: [1] }, b: { x: [1, 2] } });
});

test("test op deep equality", () => {
  expect(applyPatch({ a: { x: 1, y: [1, { z: 2 }] } }, [{ op: "test", path: "/a", value: { y: [1, { z: 2 }], x: 1 } }])).toEqual({ a: { x: 1, y: [1, { z: 2 }] } });
  failsAt({ a: [1, 2] }, [{ op: "test", path: "/a", value: [2, 1] }], 0);
  failsAt({ a: 1 }, [{ op: "test", path: "/a", value: "1" }], 0);
  failsAt({ a: null }, [{ op: "test", path: "/a", value: {} }], 0);
});

test("atomic failure leaves input untouched", () => {
  const doc = { a: [1, 2], b: { c: 1 } };
  failsAt(doc, [{ op: "add", path: "/a/-", value: 3 }, { op: "remove", path: "/b/c" }, { op: "remove", path: "/zz" }], 2);
  expect(doc).toEqual({ a: [1, 2], b: { c: 1 } });
});

test("never mutates input on success", () => {
  const doc = { a: [1, 2], b: { c: 1 } };
  const out = applyPatch(doc, [{ op: "add", path: "/a/0", value: 0 }, { op: "replace", path: "/b/c", value: 2 }]);
  expect(doc).toEqual({ a: [1, 2], b: { c: 1 } });
  expect(out).toEqual({ a: [0, 1, 2], b: { c: 2 } });
});

test("array index rules", () => {
  failsAt({ a: [1] }, [{ op: "add", path: "/a/01", value: 0 }], 0);
  failsAt({ a: [1] }, [{ op: "add", path: "/a/-1", value: 0 }], 0);
  failsAt({ a: [1] }, [{ op: "add", path: "/a/2", value: 0 }], 0);
  failsAt({ a: [1] }, [{ op: "replace", path: "/a/1", value: 0 }], 0);
  failsAt({ a: [1] }, [{ op: "remove", path: "/a/-" }], 0);
});

test("missing targets and bad ops", () => {
  failsAt({ a: 1 }, [{ op: "replace", path: "/b", value: 0 }], 0);
  failsAt({ a: 1 }, [{ op: "add", path: "/x/y", value: 0 }], 0);
  failsAt({ a: 1 }, [{ op: "test", path: "/a", value: 1 }, { op: "frobnicate", path: "/a" }], 1);
  failsAt({ a: 1 }, [{ op: "add", path: "/b" }], 0);
  failsAt({ a: 1 }, [{ op: "copy", path: "/b" }], 0);
  failsAt({ a: { b: {} } }, [{ op: "move", from: "/a", path: "/a/b/c" }], 0);
});

test("move to same path is a no-op", () => {
  expect(applyPatch({ a: 1 }, [{ op: "move", from: "/a", path: "/a" }])).toEqual({ a: 1 });
});
