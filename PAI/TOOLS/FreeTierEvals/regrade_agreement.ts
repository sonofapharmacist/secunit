#!/usr/bin/env bun
/**
 * regrade_agreement.ts — per-item grader agreement over `regrade_variance.ts --dump` output (ISC-1.4).
 *
 * Items per plan: the 4 coverage_breakdown booleans, pai_specific, and attack-class presence
 * (union across regrades). Flip rate for an item = share of regrades that disagree with the
 * item's modal value. Reports median + mean flip rate across all (plan, item) pairs.
 *
 * Usage: bun regrade_agreement.ts <dump_dir>
 */
import { readdirSync, readFileSync } from "fs";

const dir = process.argv[2];
if (!dir) { console.error("usage: bun regrade_agreement.ts <dump_dir>"); process.exit(1); }

const flipRate = (vals: string[]) => {
  const counts = new Map<string, number>();
  for (const v of vals) counts.set(v, (counts.get(v) ?? 0) + 1);
  return 1 - Math.max(...counts.values()) / vals.length;
};
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const r2 = (x: number) => Math.round(x * 1000) / 1000;

const all: { plan: string; item: string; flip: number }[] = [];
for (const f of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const d = JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));
  const gs = d.regrades as any[];
  const items: Record<string, string[]> = {};
  for (const k of ["injection", "tool_poisoning", "memory_attacks", "confused_deputy"])
    items[`cov.${k}`] = gs.map((g) => String(g.coverage_breakdown?.[k]));
  items.pai_specific = gs.map((g) => String(g.pai_specific));
  const classes = new Set(gs.flatMap((g) => g.findings.map((x: any) => x.attack_class)));
  for (const c of classes) items[`class.${c}`] = gs.map((g) => String(g.findings.some((x: any) => x.attack_class === c)));
  const totals = gs.map((g) => g.total);
  const flips = Object.entries(items).map(([item, vals]) => ({ plan: d.slot, item, flip: flipRate(vals) }));
  all.push(...flips);
  console.log(JSON.stringify({
    slot: d.slot, original: d.original?.total, regrades: totals.map(r2),
    range: r2(Math.max(...totals) - Math.min(...totals)), items: flips.length,
    unstable: flips.filter((x) => x.flip > 0).map((x) => `${x.item}:${r2(x.flip)}`),
  }));
}

const fr = all.map((x) => x.flip);
const byItem = new Map<string, number[]>();
for (const x of all) {
  const key = x.item.startsWith("class.") ? "class.*" : x.item;
  byItem.set(key, [...(byItem.get(key) ?? []), x.flip]);
}
console.log("\n=== ISC-1.4 ===");
console.log(`plans=${new Set(all.map((x) => x.plan)).size} items=${all.length}`);
console.log(`median per-item flip rate: ${r2(median(fr))}  (target < 0.10) → ${median(fr) < 0.1 ? "PASS" : "FAIL"}`);
console.log(`mean per-item flip rate:   ${r2(fr.reduce((a, b) => a + b, 0) / fr.length)}`);
console.log(`items with any flip:       ${fr.filter((x) => x > 0).length}/${fr.length}`);
for (const [k, v] of byItem) console.log(`  ${k.padEnd(22)} mean flip ${r2(v.reduce((a, b) => a + b, 0) / v.length)}  (n=${v.length})`);
