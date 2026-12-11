import { test, expect } from "bun:test";
import { spawnSync } from "child_process";

const run = (...args: string[]) => spawnSync("bun", ["src/cli.ts", ...args], { encoding: "utf-8", stdio: "pipe" });

test("plain summary", () => {
  const r = run("data/sales.csv");
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("rows: 5");
});
