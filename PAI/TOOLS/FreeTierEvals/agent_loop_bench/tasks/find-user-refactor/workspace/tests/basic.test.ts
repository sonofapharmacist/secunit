import { test, expect, beforeEach } from "bun:test";
import { seedUsers } from "../src/store";
import { login } from "../src/auth";

beforeEach(() => seedUsers([{ id: "a", email: "a@x", name: "Ann", disabled: false }]));

test("login ok", () => {
  expect(login("a")).toEqual({ ok: true, userId: "a" });
});
