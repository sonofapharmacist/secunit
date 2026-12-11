import { test, expect, beforeEach } from "bun:test";
import * as store from "../src/store";
import { login } from "../src/auth";
import { managerChain } from "../src/org";
import { recipients } from "../src/notify";
import { displayName } from "../src/profile";
import { readFileSync, readdirSync } from "fs";

beforeEach(() =>
  store.seedUsers([
    { id: "a", email: "a@x", name: "Ann", disabled: false, managerId: "b" },
    { id: "b", email: "b@x", name: "Bo", disabled: true, managerId: "c" },
    { id: "c", email: "c@x", name: "Cy", disabled: false, managerId: "ghost" },
  ]),
);

test("findUser exists and returns undefined for unknown", () => {
  expect(typeof (store as any).findUser).toBe("function");
  expect((store as any).findUser("a").name).toBe("Ann");
  expect((store as any).findUser("zzz")).toBeUndefined();
});

test("getUserById is gone", () => {
  expect((store as any).getUserById).toBeUndefined();
  for (const f of readdirSync("src")) {
    expect(readFileSync(`src/${f}`, "utf-8")).not.toContain("getUserById");
  }
});

test("no try/catch left around lookups", () => {
  for (const f of ["auth.ts", "org.ts", "notify.ts"]) {
    expect(readFileSync(`src/${f}`, "utf-8")).not.toMatch(/\btry\s*\{/);
  }
});

test("login behaviour preserved", () => {
  expect(login("a")).toEqual({ ok: true, userId: "a" });
  expect(login("b")).toEqual({ ok: false, reason: "disabled" });
  expect(login("q")).toEqual({ ok: false, reason: "no-such-user" });
});

test("manager chain preserved", () => {
  expect(managerChain("a")).toEqual(["b", "c"]);
  expect(managerChain("q")).toEqual([]);
});

test("recipients preserved", () => {
  expect(recipients(["a", "b", "nope", "c"])).toEqual(["a@x", "c@x"]);
});

test("displayName for unknown user", () => {
  expect(displayName("b")).toBe("Bo (disabled)");
  expect(displayName("nope")).toBe("(unknown user)");
});
