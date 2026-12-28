/**
 * Night lane — type gate. `bun test` strips types without checking them, so a patch can pass every
 * test and still break the typecheck (2026-12-12: whetstone-robots-redos was green with 9 errors).
 *
 * The gate compares, it doesn't demand a clean project: tsc runs before the agent and again on its
 * patch, and only errors that weren't there before fail the task. The tsconfig and the configs it
 * extends are the original ones both times, and the caller grades a clean copy with only the patch
 * applied, so an agent can't pass by loosening a config or touching node_modules. The patch's own configs are
 * put back after each check: verify runs there next and must see what the patch really does (03a4c421). A project that had no
 * usable baseline says why ("n/a: ..."); one that stops typechecking because of the patch fails.
 */

import { cpSync, mkdirSync, readFileSync, rmSync } from "fs";
import { dirname, join } from "path";
import { runOffline, type DockerResult } from "../lib/agent-container";

export const TYPES_TIMEOUT_MS = 2 * 60_000;
export const TYPES_BUDGET_MS = 4 * 60_000; // all projects, retries included; GRADE_MARGIN_MIN counts on it

export interface TypeError1 { file: string; code: string; message: string; line: string }
export interface Project { dir: string; tsc: string; errors: TypeError1[] }
export interface TypeBaseline { projects: Project[]; unchecked: Array<{ dir: string; why: string }> }
export type TypesResult = { ok: true | false | null; detail: string; fresh: string[] };

/** Errors from `tsc --pretty false`. file is "" for a project-level error with no location. */
export function parseTsc(out: string): TypeError1[] {
  const errors: TypeError1[] = [];
  for (const line of out.split(/\r?\n/)) {
    const at = line.match(/^(\S.*?)\(\d+,\d+\): error (TS\d+): (.*)$/);
    const global = at ? null : line.match(/^error (TS\d+): (.*)$/);
    if (at) errors.push({ file: at[1]!, code: at[2]!, message: at[3]!, line });
    else if (global) errors.push({ file: "", code: global[1]!, message: global[2]!, line });
  }
  return errors;
}

/** Errors in `after` beyond those in `before`. Line numbers shift, so match on file, code and message, with counts. */
export function newErrors(before: TypeError1[], after: TypeError1[]): TypeError1[] {
  const key = (e: TypeError1) => `${e.file}\0${e.code}\0${e.message}`;
  const left = new Map<string, number>();
  for (const e of before) left.set(key(e), (left.get(key(e)) ?? 0) + 1);
  return after.filter((e) => {
    const n = left.get(key(e)) ?? 0;
    if (n) left.set(key(e), n - 1);
    return !n;
  });
}

/**
 * tsc skips type checking when the project itself is broken (a project-level error) or a file doesn't
 * parse (TS1xxx). Comparing against such a run would miss real errors, so it can't be a baseline.
 */
export function unusable(r: Pick<DockerResult, "status" | "timedOut">, errors: TypeError1[]): string | null {
  if (r.timedOut) return "tsc timed out";
  const blocker = errors.find((e) => !e.file || /^TS1\d{3}$/.test(e.code));
  if (blocker) return `tsc can't check this project: ${blocker.line.slice(0, 160)}`;
  if (r.status !== 0 && !errors.length) return `tsc exited ${r.status} with no errors listed`;
  return null;
}

const MANIFEST = /(^|\/)(package\.json|bun\.lockb?|tsconfig[^/]*\.json)$/;

/**
 * Every project the task's paths belong to: the nearest tsconfig.json at or above each path, "." being the
 * root. The manifests the planner adds for installs don't count, or a package would drag in its parents.
 */
export function projectDirs(paths: string[] | undefined, has: (p: string) => boolean): string[] {
  const code = (paths ?? []).filter((p) => !MANIFEST.test(p));
  const found = new Set<string>();
  for (const p of code.length ? code : paths?.length ? paths : ["."]) {
    for (let d = p.replace(/\/+$/, "") || "."; ; d = dirname(d)) {
      if (has(join(d, "tsconfig.json"))) { found.add(d); break; }
      if (d === ".") break;
    }
  }
  return [...found].sort();
}

/** The nearest installed tsc at or above `dir`, as a path from the workspace root. */
export function findTsc(dir: string, has: (p: string) => boolean): string | null {
  for (let d = dir; ; d = dirname(d)) {
    const bin = join(d, "node_modules/.bin/tsc");
    if (has(bin)) return bin;
    if (d === ".") return null;
  }
}

/**
 * The project's tsconfig.json and every config it extends, as paths from the workspace root. A base from a
 * package isn't listed: it lives in node_modules, which a patch can't change.
 */
export function configChain(dir: string, read: (p: string) => string | null): string[] {
  const out: string[] = [];
  const visit = (p: string) => {
    const text = out.includes(p) ? null : read(p);
    if (text === null) return;
    out.push(p);
    let ext: unknown;
    try { ext = (Bun.JSONC.parse(text) as { extends?: unknown } | null)?.extends; } catch { return; }
    for (const e of Array.isArray(ext) ? ext : [ext]) {
      if (typeof e !== "string" || !/^\.\.?(\/|$)/.test(e)) continue;
      const target = join(dirname(p), e);
      if (target.startsWith("..")) continue;
      visit(read(target) === null ? `${target}.json` : target);
    }
  };
  visit(join(dir, "tsconfig.json"));
  return out;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Runs from the workspace root. `bun` runs tsc, as the image's node isn't guaranteed. */
export const tscCommand = (b: Pick<Project, "dir" | "tsc">) =>
  `bun ${quote("./" + b.tsc)} --noEmit --pretty false -p ${quote("./" + b.dir)}`;

/** Before the agent runs: each project's existing errors, or why none can be checked. Keeps the original configs in `keep`. */
export async function typeBaseline(ws: string, paths: string[] | undefined, keep: string, has: (p: string) => boolean, name: string): Promise<TypeBaseline | string> {
  const dirs = projectDirs(paths, has);
  if (!dirs.length) return "no tsconfig.json";
  const base: TypeBaseline = { projects: [], unchecked: [] };
  rmSync(keep, { recursive: true, force: true });
  const read = (p: string) => { try { return readFileSync(join(ws, p), "utf-8"); } catch { return null; } };
  for (const dir of dirs) {
    const tsc = findTsc(dir, has);
    if (!tsc) { base.unchecked.push({ dir, why: "TypeScript isn't installed" }); continue; }
    const r = await runOffline(ws, `${tscCommand({ dir, tsc })} 2>&1`, TYPES_TIMEOUT_MS, { name });
    const errors = parseTsc(r.stdout);
    const why = unusable(r, errors);
    if (why) { base.unchecked.push({ dir, why }); continue; }
    for (const c of configChain(dir, read)) {
      mkdirSync(join(keep, dirname(c)), { recursive: true });
      cpSync(join(ws, c), join(keep, c));
    }
    base.projects.push({ dir, tsc, errors });
  }
  return base.projects.length ? base : base.unchecked.map((u) => (dirs.length > 1 ? `${u.dir}: ${u.why}` : u.why)).join("; ");
}

/** One project's tsc run after the patch. `broke`: tsc worked before the patch and gives no usable answer now. */
export interface ProjectRun { dir: string; before: TypeError1[]; after: TypeError1[]; broke: string | null }

/**
 * The verdict over all projects. A project that typechecked before the patch and can't be checked after it
 * fails the gate (finding 6f85b6d2): "can't tell" is only for projects that never had a baseline.
 */
export function judgeTypes(runs: ProjectRun[], unchecked: TypeBaseline["unchecked"]): TypesResult {
  const errors = runs.flatMap((r) => newErrors(r.before, r.after).map((e) => e.line));
  const broke = runs.filter((r) => r.broke && !newErrors(r.before, r.after).length).map((r) => `${r.dir}: ${r.broke} with this patch, but not without it`);
  const skipped = unchecked.length ? `; not checked: ${unchecked.map((u) => `${u.dir} (${u.why})`).join(", ")}` : "";
  if (errors.length || broke.length) {
    const what = [errors.length ? `${errors.length} new type error${errors.length === 1 ? "" : "s"}` : "", ...broke].filter(Boolean).join("; ");
    return { ok: false, detail: what + skipped, fresh: [...errors, ...broke] };
  }
  const old = runs.reduce((n, r) => n + r.before.length, 0);
  return { ok: true, detail: `ok${old ? ` (${old} already there)` : ""}${skipped}`, fresh: [] };
}

/** With the patch applied: rerun each project with the original configs and judge only the new errors. */
export async function gradeTypes(ws: string, base: TypeBaseline | string, keep: string, name: string): Promise<TypesResult & { log: string }> {
  if (typeof base === "string") return { ok: null, detail: `n/a: ${base}`, fresh: [], log: "" };
  const runs: ProjectRun[] = [];
  let log = "";
  const end = Date.now() + TYPES_BUDGET_MS;
  for (const p of base.projects) {
    let after: TypeError1[] = [], broke: string | null = null;
    // Twice, so a one-off stall on this small host isn't blamed on the patch. The budget covers all projects.
    for (let i = 0; i < 2; i++) {
      const r = await runOffline(ws, `${tscCommand(p)} 2>&1`, Math.max(10_000, Math.min(TYPES_TIMEOUT_MS, end - Date.now())), { name, overlay: keep, restore: true });
      log += r.stdout;
      after = parseTsc(r.stdout);
      broke = unusable(r, after);
      if (!broke || after.length) break;
    }
    runs.push({ dir: p.dir, before: p.errors, after, broke });
  }
  return { ...judgeTypes(runs, base.unchecked), log };
}

/** What the agent is told, so it can fix its own type errors. "" when there is no gate. */
export function typesFooter(base: TypeBaseline | string): string {
  if (typeof base === "string") return "";
  const n = base.projects.reduce((s, p) => s + p.errors.length, 0);
  const old = n ? ` It already reports ${n} error(s) that aren't yours to fix; don't add any.` : "";
  return ` Your change must also add no TypeScript errors: check with ${base.projects.map((p) => `\`${tscCommand(p)}\``).join(" and ")} from /work.${old} Don't change tsconfig.json, and don't silence errors with \`any\` or \`@ts-ignore\`.`;
}
