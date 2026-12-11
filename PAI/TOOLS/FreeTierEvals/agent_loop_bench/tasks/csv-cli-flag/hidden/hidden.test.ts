import { test, expect } from "bun:test";
import { spawnSync } from "child_process";
import { writeFileSync, mkdtempSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const run = (...args: string[]) => spawnSync("bun", ["src/cli.ts", ...args], { encoding: "utf-8", stdio: "pipe" });

test("plain summary handles quoted comma field", () => {
  const r = run("data/sales.csv");
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("rows: 5");
  // 7.5 + 2.5 + 20 + 22.5 + 99.99
  expect(r.stdout).toContain("revenue: 152.49");
});

test("group-by region text", () => {
  const r = run("data/sales.csv", "--group-by", "region");
  expect(r.status).toBe(0);
  expect(r.stdout.trim().split("\n")).toEqual(["south\t102.49", "north\t27.50", "east\t22.50"]);
});

test("flags before path", () => {
  const r = run("--group-by", "product", "data/sales.csv");
  expect(r.status).toBe(0);
  expect(r.stdout.trim().split("\n")).toEqual(["gizmo, large\t99.99", "widget\t32.50", "gadget\t20.00"]);
});

test("json summary", () => {
  const r = run("data/sales.csv", "--format", "json");
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({ rows: 5, revenue: 152.49 });
});

test("json group-by", () => {
  const r = run("--format", "json", "data/sales.csv", "--group-by", "region");
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual([
    { key: "south", revenue: 102.49 },
    { key: "north", revenue: 27.5 },
    { key: "east", revenue: 22.5 },
  ]);
});

test("tie broken by value ascending", () => {
  const d = mkdtempSync(join(tmpdir(), "csv-"));
  const f = join(d, "t.csv");
  writeFileSync(f, "region,units,price\nzeta,1,5\nalpha,1,5\nmid,2,5\n");
  const r = run(f, "--group-by", "region");
  expect(r.stdout.trim().split("\n")).toEqual(["mid\t10.00", "alpha\t5.00", "zeta\t5.00"]);
});

test("unknown column exits 2", () => {
  const r = run("data/sales.csv", "--group-by", "colour");
  expect(r.status).toBe(2);
  expect(r.stderr).toContain("unknown column");
});
