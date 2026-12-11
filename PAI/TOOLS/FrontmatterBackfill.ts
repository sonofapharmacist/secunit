#!/usr/bin/env bun
/**
 * FrontmatterBackfill — ISC-29 pilot (your-inference-host realm-of-the-possible ISA, catalog job #7).
 *
 * Drafts the frontmatter fields KnowledgeValidator requires (title, type, tags, created,
 * updated, quality) for Research notes that fail its Schema check. Writes a proposals file;
 * never touches a note.
 *
 * Deterministic first: type from the directory, title from the H1, created/updated from a
 * body Date line or git history, block-style `tags:` lists flattened to the inline form the
 * validator parses. Only tags and quality go to the local model (KAT, fast tier, thinking off,
 * JSON-schema output). Verifier: every tag must already exist in the archive's tag vocabulary,
 * the body after the frontmatter must be byte-identical, and the proposed file must pass
 * KnowledgeValidator with zero Schema findings. Anything else lands in rejects.jsonl.
 *
 * USAGE
 *   bun TOOLS/FrontmatterBackfill.ts backfill [--limit N] [--out DIR]
 *   bun TOOLS/FrontmatterBackfill.ts calibrate [--n 30] [--out DIR]   # hide known tags/quality, score guesses
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, appendFileSync, statSync } from "fs";
import { join, basename, relative } from "path";
import { tmpdir } from "os";
import { spawnSync } from "child_process";
import { localInferenceOrigin } from "./FreeTierEvals/local_host";
import { waitForIdleSlots } from "./FreeTierEvals/harness_variant";

const HOME = process.env.HOME!;
const CLAUDE_DIR = join(HOME, ".claude");
const PAI_DIR = process.env.PAI_DIR || join(CLAUDE_DIR, "PAI");
const RESEARCH_DIR = join(PAI_DIR, "MEMORY", "KNOWLEDGE", "Research");
const VALIDATOR = join(PAI_DIR, "TOOLS", "KnowledgeValidator.ts");
const DEFAULT_OUT = join(PAI_DIR, "MEMORY", "WORK", "20260929-212331_ubullm-realm-of-the-possible", "pilot-29-frontmatter");
const MODEL = "kat_coder_v25_apex";
const REQUIRED = ["title", "type", "tags", "created", "updated", "quality"] as const;
const BODY_CHARS = 8000;
const MIN_TAGS = 2;

// ---------------------------------------------------------------------------
// Parsing (mirrors KnowledgeValidator.parseFrontmatter, plus block-list tags)
// ---------------------------------------------------------------------------

export interface ParsedNote {
  hasFm: boolean;
  fmLines: string[];
  body: string; // everything after the closing ---\n (or the whole file without frontmatter)
  fields: Record<string, string>; // top-level scalar values, raw
  blockTags: { start: number; end: number; tags: string[] } | null; // fmLines index range [start, end)
  inlineTags: string[] | null;
}

export function parseNote(content: string): ParsedNote {
  const m = content.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { hasFm: false, fmLines: [], body: content, fields: {}, blockTags: null, inlineTags: null };
  const fmLines = m[1].split("\n");
  const fields: Record<string, string> = {};
  let blockTags: ParsedNote["blockTags"] = null;
  let inlineTags: string[] | null = null;
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    const c = line.indexOf(":");
    if (c <= 0 || line.startsWith(" ") || line.startsWith("\t")) continue;
    const key = line.slice(0, c).trim();
    const val = line.slice(c + 1).trim();
    fields[key] = val;
    if (key !== "tags") continue;
    if (val.startsWith("[") && val.endsWith("]")) inlineTags = splitInline(val);
    else if (val === "") {
      let j = i + 1;
      const tags: string[] = [];
      while (j < fmLines.length && /^\s+-\s+/.test(fmLines[j])) {
        tags.push(fmLines[j].replace(/^\s+-\s+/, "").trim().replace(/['"]/g, ""));
        j++;
      }
      if (tags.length) blockTags = { start: i, end: j, tags };
    }
  }
  return { hasFm: true, fmLines, body: content.slice(m[0].length), fields, blockTags, inlineTags };
}

function splitInline(v: string): string[] {
  return v.slice(1, -1).split(",").map((s) => s.trim().replace(/['"]/g, "")).filter(Boolean);
}

const unquote = (v: string | undefined) => (v ?? "").replace(/^"(.*)"$/, "$1").trim();
const present = (p: ParsedNote, k: string) => unquote(p.fields[k]) !== "";

/** Required fields the validator would flag. Block-list tags count as missing: the validator reads `tags:` as "". */
export function missingFields(p: ParsedNote): string[] {
  if (!p.hasFm) return [...REQUIRED];
  return REQUIRED.filter((k) => {
    if (k === "tags") return !(p.inlineTags && p.inlineTags.length > 0);
    if (k === "quality") { const q = Number(unquote(p.fields.quality)); return !present(p, k) || isNaN(q) || q < 0 || q > 10; }
    return !present(p, k);
  });
}

// ---------------------------------------------------------------------------
// Deterministic field sources
// ---------------------------------------------------------------------------

const DATE = /(\d{4}-\d{2}-\d{2})/;

export function h1Title(body: string): string | null {
  const m = body.match(/^#\s+(.+?)\s*$/m);
  return m ? m[1].replace(/\*\*/g, "").trim() : null;
}

export function bodyDate(body: string, label: "Date" | "Updated"): string | null {
  const re = new RegExp(`\\*\\*${label}:?\\*\\*:?\\s*${DATE.source}`);
  return body.slice(0, 2000).match(re)?.[1] ?? null;
}

function gitDates(file: string): { first: string | null; last: string | null } {
  const rel = relative(CLAUDE_DIR, file);
  const r = spawnSync("git", ["-C", CLAUDE_DIR, "log", "--follow", "--format=%as", "--", rel], { encoding: "utf-8", stdio: "pipe" });
  const ds = (r.stdout ?? "").split("\n").filter((l) => DATE.test(l));
  return { first: ds.at(-1) ?? null, last: ds[0] ?? null };
}

export interface Field { value: string; source: string }

export function deterministicFields(p: ParsedNote, git: { first: string | null; last: string | null }): Record<string, Field> {
  const out: Record<string, Field> = {};
  const miss = new Set(missingFields(p));
  if (miss.has("type")) out.type = { value: "research", source: "directory" };
  if (miss.has("title")) {
    const t = h1Title(p.body);
    if (t) out.title = { value: `"${t.replace(/"/g, '\\"')}"`, source: "h1" };
  }
  const fmDate = DATE.exec(unquote(p.fields.date))?.[1] ?? null;
  const created = fmDate ? { value: fmDate, source: "fm.date" }
    : bodyDate(p.body, "Date") ? { value: bodyDate(p.body, "Date")!, source: "body.Date" }
    : git.first ? { value: git.first, source: "git.first" } : null;
  if (miss.has("created") && created) out.created = created;
  if (miss.has("updated")) {
    const u = bodyDate(p.body, "Updated") ? { value: bodyDate(p.body, "Updated")!, source: "body.Updated" }
      : git.last ? { value: git.last, source: "git.last" }
      : present(p, "created") ? { value: unquote(p.fields.created), source: "fm.created" } : created;
    if (u) out.updated = u;
  }
  if (miss.has("tags") && p.blockTags) out.tags = { value: `[${p.blockTags.tags.join(", ")}]`, source: "block-list" };
  return out;
}

// ---------------------------------------------------------------------------
// Model step: tags + quality
// ---------------------------------------------------------------------------

export function buildPrompt(body: string, commonTags: string[]) {
  const system = "You label notes in a personal research knowledge base. You return JSON only.";
  const user = [
    "Assign frontmatter tags and a quality score to the research note below.",
    "",
    "Tags: 3 to 6 lowercase kebab-case tags. Use tags from this existing vocabulary; a tag not in the archive will be discarded:",
    commonTags.join(", "),
    "",
    "Quality (integer 0-10) reflects insight value, not source length. A short aside that shifts a frame is a 9. A long document that restates known facts is a 4. Most notes in this archive score 5 to 8.",
    "",
    "Note:",
    "<<<",
    body.slice(0, BODY_CHARS),
    ">>>",
  ].join("\n");
  return { system, user };
}

const RESPONSE_SCHEMA = {
  type: "object",
  properties: { tags: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 8 }, quality: { type: "integer", minimum: 0, maximum: 10 } },
  required: ["tags", "quality"],
};

export type ModelVerdict =
  | { ok: true; tags: string[]; dropped: string[]; quality: number }
  | { ok: false; reason: string; dropped?: string[] };

/** Out-of-vocabulary tags are dropped (and recorded as candidate new tags); fewer than MIN_TAGS left is a
 *  reject, but only when the note needs tags. A note that only needs quality isn't failed on tags it won't use. */
export function verifyModelOutput(raw: string, vocab: Set<string>, needTags: boolean): ModelVerdict {
  let j: any;
  try { j = JSON.parse(raw); } catch { return { ok: false, reason: "unparseable JSON" }; }
  if (!Array.isArray(j?.tags)) return { ok: false, reason: "tags not an array" };
  const q = j.quality;
  if (!Number.isInteger(q) || q < 0 || q > 10) return { ok: false, reason: `quality invalid: ${q}` };
  const norm = [...new Set(j.tags.map((t: unknown) => String(t).trim().toLowerCase()))] as string[];
  const tags = norm.filter((t) => vocab.has(t));
  const dropped = norm.filter((t) => !vocab.has(t));
  if (needTags && tags.length < MIN_TAGS) return { ok: false, reason: `${tags.length} in-vocabulary tags (need ${MIN_TAGS})`, dropped };
  return { ok: true, tags: tags.slice(0, 6), dropped, quality: q };
}

async function callKat(system: string, user: string): Promise<{ raw: string; ms: number; outTokens: number }> {
  const origin = localInferenceOrigin("11436");
  await waitForIdleSlots(async () => (await fetch(`${origin}/slots`)).json(), { pollMs: 5000, maxWaitMs: 600_000 });
  const t0 = Date.now();
  const res = await fetch(`${origin}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: "system", content: system }, { role: "user", content: user }],
      max_tokens: 300,
      chat_template_kwargs: { enable_thinking: false },
      response_format: { type: "json_schema", json_schema: { name: "frontmatter", schema: RESPONSE_SCHEMA } },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const j: any = await res.json();
  return { raw: j.choices?.[0]?.message?.content ?? "", ms: Date.now() - t0, outTokens: j.usage?.completion_tokens ?? 0 };
}

// ---------------------------------------------------------------------------
// Assembling the proposed file
// ---------------------------------------------------------------------------

/** Rewrites only what's missing: inserts fields before the closing ---, or replaces a block tags list in place. */
export function assemble(p: ParsedNote, add: Record<string, Field>): string {
  const order = REQUIRED.filter((k) => add[k]);
  if (!p.hasFm) return `---\n${order.map((k) => `${k}: ${add[k].value}`).join("\n")}\n---\n\n${p.body}`;
  let lines = [...p.fmLines];
  if (add.tags && p.blockTags) {
    lines.splice(p.blockTags.start, p.blockTags.end - p.blockTags.start, `tags: ${add.tags.value}`);
  }
  const ensure = (k: string, v: string) => {
    const i = lines.findIndex((l) => l.startsWith(`${k}:`));
    if (i >= 0) lines[i] = `${k}: ${v}`; else lines.push(`${k}: ${v}`);
  };
  for (const k of order) if (!(k === "tags" && p.blockTags)) ensure(k, add[k].value);
  return `---\n${lines.join("\n")}\n---\n${p.body}`;
}

/** Runs the real validator over proposed files; returns Schema findings per slug. */
function validateProposals(files: Record<string, string>): Record<string, string[]> {
  const dir = mkdtempSync(join(tmpdir(), "fm-backfill-"));
  try {
    for (const [slug, content] of Object.entries(files)) writeFileSync(join(dir, `${slug}.md`), content);
    const r = spawnSync("bun", [VALIDATOR, dir, "--json"], { encoding: "utf-8", stdio: "pipe", maxBuffer: 64 << 20 });
    const j = JSON.parse(r.stdout);
    const out: Record<string, string[]> = Object.fromEntries(Object.keys(files).map((s) => [s, []]));
    for (const rep of j.reports) out[rep.slug] = rep.findings.filter((f: any) => f.code === "Schema").map((f: any) => f.message);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

function researchNotes(): string[] {
  return readdirSync(RESEARCH_DIR).filter((f) => f.endsWith(".md") && !f.startsWith("_")).sort().map((f) => join(RESEARCH_DIR, f));
}

function tagCounts(files: string[]): Map<string, number> {
  const c = new Map<string, number>();
  for (const f of files) {
    const p = parseNote(readFileSync(f, "utf-8"));
    for (const t of p.inlineTags ?? p.blockTags?.tags ?? []) c.set(t.toLowerCase(), (c.get(t.toLowerCase()) ?? 0) + 1);
  }
  return c;
}

const common = (c: Map<string, number>) => [...c].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).map(([t]) => t);

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function backfill(outDir: string, limit: number) {
  const files = researchNotes();
  const counts = tagCounts(files);
  const vocab = new Set(counts.keys());
  const commonTags = common(counts);
  const targets = files.filter((f) => missingFields(parseNote(readFileSync(f, "utf-8"))).length > 0).slice(0, limit);
  console.log(`backfill: ${targets.length} notes fail Schema; vocab ${vocab.size} (${commonTags.length} shown to the model)`);

  const proposed: Record<string, string> = {};
  const meta: Record<string, any> = {};
  const rejects: any[] = [];
  let n = 0;
  for (const f of targets) {
    n++;
    const slug = basename(f, ".md");
    const original = readFileSync(f, "utf-8");
    const p = parseNote(original);
    const add = deterministicFields(p, gitDates(f));
    const needModel = missingFields(p).filter((k) => !add[k] && (k === "tags" || k === "quality"));
    let model: any = null;
    if (needModel.length) {
      try {
        const { system, user } = buildPrompt(p.body, commonTags);
        const r = await callKat(system, user);
        const v = verifyModelOutput(r.raw, vocab, needModel.includes("tags"));
        model ={ ms: r.ms, out_tokens: r.outTokens, raw: r.raw, verdict: v };
        if (v.ok === false) { rejects.push({ slug, stage: "model", reason: v.reason, model }); continue; }
        if (needModel.includes("tags")) add.tags = { value: `[${v.tags.join(", ")}]`, source: "kat" };
        if (needModel.includes("quality")) add.quality = { value: String(v.quality), source: "kat" };
      } catch (e) {
        rejects.push({ slug, stage: "call", reason: (e as Error).message });
        continue;
      }
    }
    const unresolved = missingFields(p).filter((k) => !add[k]);
    if (unresolved.length) { rejects.push({ slug, stage: "deterministic", reason: `no source for ${unresolved.join(", ")}` }); continue; }
    const content = assemble(p, add);
    if (parseNote(content).body.replace(/^\n/, "") !== p.body.replace(/^\n/, "")) {
      rejects.push({ slug, stage: "body-integrity", reason: "body changed" });
      continue;
    }
    proposed[slug] = content;
    meta[slug] = { file: relative(PAI_DIR, f), fields: add, model };
    if (n % 20 === 0) console.log(`  ${n}/${targets.length}`);
  }

  const schema = validateProposals(proposed);
  mkdirSync(outDir, { recursive: true });
  const propPath = join(outDir, "proposals.jsonl");
  const rejPath = join(outDir, "rejects.jsonl");
  writeFileSync(propPath, "");
  writeFileSync(rejPath, rejects.map((r) => JSON.stringify(r)).join("\n") + (rejects.length ? "\n" : ""));
  let accepted = 0;
  for (const [slug, content] of Object.entries(proposed)) {
    if (schema[slug].length) { appendFileSync(rejPath, JSON.stringify({ slug, stage: "validator", reason: schema[slug].join("; ") }) + "\n"); continue; }
    accepted++;
    const fm = content.match(/^---\n[\s\S]*?\n---\n/)![0];
    appendFileSync(propPath, JSON.stringify({ slug, ...meta[slug], frontmatter: fm }) + "\n");
  }
  const sources: Record<string, number> = {};
  for (const m of Object.values(meta)) for (const [k, v] of Object.entries(m.fields as Record<string, Field>)) sources[`${k}:${v.source}`] = (sources[`${k}:${v.source}`] ?? 0) + 1;
  const modelCalls = Object.values(meta).filter((m) => m.model).length + rejects.filter((r) => r.stage === "model").length;
  const summary = { ts: new Date().toISOString(), model: MODEL, targets: targets.length, accepted, rejected: targets.length - accepted, model_calls: modelCalls, field_sources: sources };
  writeFileSync(join(outDir, "backfill-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

/** Seeded Fisher-Yates so the calibration sample is reproducible. */
function sample<T>(xs: T[], n: number, seed: number): T[] {
  const a = [...xs];
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a.slice(0, n);
}

async function calibrate(outDir: string, n: number) {
  const files = researchNotes();
  const counts = tagCounts(files);
  const known = files.filter((f) => {
    const p = parseNote(readFileSync(f, "utf-8"));
    return (p.inlineTags?.length ?? 0) > 0 && missingFields(p).length === 0;
  });
  const picks = sample(known, n, 20261017);
  console.log(`calibrate: ${picks.length} of ${known.length} schema-clean notes, seed 20261017`);
  mkdirSync(outDir, { recursive: true });
  const rows: any[] = [];
  for (const f of picks) {
    const p = parseNote(readFileSync(f, "utf-8"));
    const truth = p.inlineTags!.map((t) => t.toLowerCase());
    // Leave-one-out vocabulary: the note's own tags don't count toward what's "in the archive".
    const loo = new Map(counts);
    for (const t of truth) loo.set(t, (loo.get(t) ?? 1) - 1);
    const vocab = new Set([...loo].filter(([, c]) => c > 0).map(([t]) => t));
    const { system, user } = buildPrompt(p.body, common(loo));
    const row: any = { slug: basename(f, ".md"), truth_tags: truth, truth_quality: Number(unquote(p.fields.quality)) };
    try {
      const r = await callKat(system, user);
      const v = verifyModelOutput(r.raw, vocab, true);
      Object.assign(row, { ms: r.ms, raw: r.raw, verdict: v });
      if (v.ok) {
        const hit = v.tags.filter((t) => truth.includes(t)).length;
        const reachable = truth.filter((t) => vocab.has(t)).length;
        Object.assign(row, { precision: hit / v.tags.length, recall_reachable: reachable ? hit / reachable : null, any_hit: hit > 0, q_err: Math.abs(v.quality - row.truth_quality) });
      }
    } catch (e) {
      row.error = (e as Error).message;
    }
    rows.push(row);
  }
  writeFileSync(join(outDir, "calibration.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const ok = rows.filter((r) => r.verdict?.ok);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  // Baselines: always guess the archive's 5 most common tags; always guess the median quality.
  const top5 = common(counts).slice(0, 5);
  const qs = rows.map((r) => r.truth_quality).sort((a, b) => a - b);
  const med = qs[Math.floor(qs.length / 2)];
  const summary = {
    ts: new Date().toISOString(), model: MODEL, n: rows.length, verifier_pass: ok.length,
    tag_precision: avg(ok.map((r) => r.precision)), tag_recall_reachable: avg(ok.filter((r) => r.recall_reachable !== null).map((r) => r.recall_reachable)),
    tag_any_hit: avg(ok.map((r) => (r.any_hit ? 1 : 0))),
    baseline_top5_precision: avg(rows.map((r) => top5.filter((t) => r.truth_tags.includes(t)).length / 5)),
    quality_mae: avg(ok.map((r) => r.q_err)), quality_within_1: avg(ok.map((r) => (r.q_err <= 1 ? 1 : 0))),
    baseline_median_quality: med, baseline_quality_mae: avg(rows.map((r) => Math.abs(r.truth_quality - med))),
    dropped_tags_per_note: avg(rows.filter((r) => r.verdict).map((r) => r.verdict.dropped?.length ?? 0)),
    p50_ms: rows.map((r) => r.ms).filter(Boolean).sort((a, b) => a - b)[Math.floor(rows.length / 2)],
  };
  writeFileSync(join(outDir, "calibration-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

/** Adds `quality_source: kat-draft` before the closing --- when the model set quality, so drafts can be found and re-scored. */
export function markDraftQuality(frontmatter: string, qualitySource: string | undefined): string {
  return qualitySource === "kat" ? frontmatter.replace(/\n---\n$/, "\nquality_source: kat-draft\n---\n") : frontmatter;
}

/**
 * Writes accepted proposals into the notes. A note modified after `--since` (the backfill run's
 * start) is skipped rather than overwritten, as is any note whose body would change.
 */
function apply(outDir: string, since: Date) {
  const props = readFileSync(join(outDir, "proposals.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  let applied = 0;
  const skipped: string[] = [];
  for (const pr of props) {
    const f = join(PAI_DIR, pr.file);
    if (statSync(f).mtime > since) { skipped.push(`${pr.slug}: modified after run`); continue; }
    const p = parseNote(readFileSync(f, "utf-8"));
    const next = markDraftQuality(pr.frontmatter, pr.fields.quality?.source) + (p.hasFm ? "" : "\n") + p.body;
    if (parseNote(next).body.replace(/^\n/, "") !== p.body.replace(/^\n/, "")) { skipped.push(`${pr.slug}: body would change`); continue; }
    writeFileSync(f, next);
    applied++;
  }
  console.log(JSON.stringify({ applied, skipped }, null, 2));
}

if (import.meta.main) {
  const cmd = process.argv[2];
  const outDir = arg("--out") ?? DEFAULT_OUT;
  if (cmd === "backfill") await backfill(outDir, Number(arg("--limit") ?? Infinity));
  else if (cmd === "calibrate") await calibrate(outDir, Number(arg("--n") ?? 30));
  else if (cmd === "apply" && arg("--since")) apply(outDir, new Date(arg("--since")!));
  else { console.error("usage: FrontmatterBackfill.ts backfill [--limit N] | calibrate [--n 30] | apply --since ISO [--out DIR]"); process.exit(2); }
}
