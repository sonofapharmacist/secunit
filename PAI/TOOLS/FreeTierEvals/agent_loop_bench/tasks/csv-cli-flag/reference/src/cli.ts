import { readFileSync } from "fs";
import { parseCsv } from "./csv";
const args = process.argv.slice(2); let file = ""; let groupBy = ""; let format = "text";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--group-by") groupBy = args[++i]; else if (args[i] === "--format") format = args[++i]; else file = args[i];
}
if (!file) { console.error("usage"); process.exit(1); }
const rows = parseCsv(readFileSync(file, "utf-8"));
const r2 = (n: number) => Math.round(n * 100) / 100;
const rev = (r: Record<string, string>) => Number(r.units) * Number(r.price);
if (groupBy) {
  if (rows.length && !(groupBy in rows[0])) { console.error(`unknown column ${groupBy}`); process.exit(2); }
  const m = new Map<string, number>(); for (const r of rows) m.set(r[groupBy], (m.get(r[groupBy]) ?? 0) + rev(r));
  const g = [...m].sort((a, b) => r2(b[1]) - r2(a[1]) || (a[0] < b[0] ? -1 : 1));
  if (format === "json") console.log(JSON.stringify(g.map(([key, v]) => ({ key, revenue: r2(v) }))));
  else for (const [k, v] of g) console.log(`${k}\t${v.toFixed(2)}`);
} else {
  const total = rows.reduce((s, r) => s + rev(r), 0);
  if (format === "json") console.log(JSON.stringify({ rows: rows.length, revenue: r2(total) }));
  else { console.log(`rows: ${rows.length}`); console.log(`revenue: ${total.toFixed(2)}`); }
}
