import { readFileSync } from "fs";
import { parseCsv } from "./csv";

const file = process.argv[2];
if (!file) {
  console.error("usage: cli.ts <file.csv>");
  process.exit(1);
}
const rows = parseCsv(readFileSync(file, "utf-8"));
const revenue = rows.reduce((s, r) => s + Number(r.units) * Number(r.price), 0);
console.log(`rows: ${rows.length}`);
console.log(`revenue: ${revenue.toFixed(2)}`);
