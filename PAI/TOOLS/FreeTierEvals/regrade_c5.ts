#!/usr/bin/env bun
/**
 * regrade_c5.ts — give back the C5 point lost to the old grader on saved unified runs.
 *
 * Until 2026-12-19 score_c5 counted any mention of POST /keys/:id/revoke as using it, so answers that
 * rejected the route lost a point. This re-reads saved answers with the fixed check. No model calls.
 *
 * Usage: bun regrade_c5.ts [--write]   (--write adds c_rescored, unified_total_rescored and c5_regrade
 *        to model_scoreboard.jsonl rows, keeping the original scores)
 *
 * c5_regrade: "full" = whole answer re-read; "partial" = only the saved excerpt (2,400 chars) was left, and
 * every mention in it rejects the route; "unresolved" = the point may be owed but the answer is gone.
 */
import { spawnSync } from "child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, isAbsolute, join } from "path";

const HERE = import.meta.dir;
const SCOREBOARD = join(HERE, "model_scoreboard.jsonl");
const CODING = join(HERE, "../../MEMORY/WORK/2026-06-15-shell-fallback-deeper-tests");
const EXCERPT = 2400; // llamacpp_eval.py keeps this much of the answer in its JSON
const OLD_CHECK = /POST\s+[|`\s]*`?\/keys\/\S+\/revoke/i;

interface C5 { c: number; notes: string; raw: string; ref?: string }

/** The C battery score and C5 entry, from llamacpp_eval.py or coding_battery.py output. */
function readC5(file: string): C5 | null {
  if (!existsSync(file) || !file.endsWith(".json")) return null;
  const j = JSON.parse(readFileSync(file, "utf8"));
  const bat = j.batteries?.find((b: any) => b.battery === "C");
  const list: any[] | undefined = bat?.results ?? (Array.isArray(j.results) ? j.results : undefined);
  const e = list?.find((r) => r.id === "C5");
  if (!e) return null;
  const c = bat ? parseInt(bat.score) : parseInt(j.score);
  return { c, notes: JSON.stringify(e.notes ?? []), raw: e.raw ?? e.response ?? "", ref: e.raw_full_ref };
}

/** The complete archived answer, wherever that run's archive ended up. */
function fullAnswer(ref: string | undefined, file: string): string | null {
  if (!ref) return null;
  for (let d = dirname(file), n = 0; n < 4; n++, d = dirname(d)) {
    for (const a of readdirSync(d).filter((x) => x.startsWith("archive"))) {
      for (const p of [join(d, a, ref), ...readdirSync(join(d, a)).map((s) => join(d, a, s, ref))])
        if (existsSync(p)) return readFileSync(p, "utf8");
    }
  }
  return null;
}

/** The grader's own check, so there is one definition of "offers the route". */
function offersRoute(text: string): boolean {
  const r = spawnSync("python3", ["-c", "import sys, coding_battery as B; print(B.offers_revoke_route(sys.stdin.read()))"],
    { cwd: HERE, input: text, encoding: "utf-8", stdio: "pipe" });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim() === "True";
}

const rows: any[] = readFileSync(SCOREBOARD, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
const fileOf = (row: any): string => {
  const f = String(row.unified_json).split("#")[0];
  // Cloud result files hold only the C score; coding_battery.py saves the answers in coding-batt-<key>.json.
  if (row.kind === "cloud") return join(CODING, `coding-batt-${row.key}.json`);
  return isAbsolute(f) ? f.replace(/^\/home\/[^/]+/, homedir()) : join(HERE, f);
};
const scored = rows.filter((r) => r.unified_total > 0 && r.unified_json);
// Re-runs on the same day overwrote the file, so it only speaks for the newest row that names it.
const newest = new Map<string, any>();
for (const r of scored) { const f = fileOf(r); if (!newest.has(f) || newest.get(f).timestamp < r.timestamp) newest.set(f, r); }

const tally: Record<string, number> = {};
for (const row of scored) {
  const file = fileOf(row), c5 = newest.get(file) === row ? readC5(file) : null;
  for (const k of ["c_rescored", "unified_total_rescored", "c5_regrade"]) delete row[k];
  let verdict: string;
  if (!c5 || c5.c !== row.c) verdict = "unresolved";
  else if (!/wrong=True/.test(c5.notes)) verdict = "unaffected";
  // Another path check failed too, so the point was lost regardless.
  else if (!/POST=True GET=True DEL\/PATCH=True rotate=True/.test(c5.notes)) verdict = "unaffected";
  else {
    const whole = fullAnswer(c5.ref, file) ?? (c5.ref || c5.raw.length === EXCERPT ? null : c5.raw);
    const text = whole ?? c5.raw;
    if (!OLD_CHECK.test(text)) verdict = "unresolved";
    else if (offersRoute(text)) verdict = "unaffected";
    else verdict = whole ? "full" : "partial";
  }
  tally[verdict] = (tally[verdict] ?? 0) + 1;
  if (verdict === "unaffected") continue;
  row.c5_regrade = verdict;
  if (verdict !== "unresolved") { row.c_rescored = row.c + 1; row.unified_total_rescored = row.unified_total + 1; }
  console.log(`${row.timestamp.slice(0, 16)}\t${row.key}\t${row.unified_total}${verdict === "unresolved" ? "" : ` → ${row.unified_total + 1}`}\t${verdict}`);
}
console.log(`${scored.length} unified rows: ${Object.entries(tally).map(([k, n]) => `${n} ${k}`).join(", ")}`);

if (process.argv.includes("--write")) {
  writeFileSync(SCOREBOARD, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  console.log("scoreboard updated");
}
