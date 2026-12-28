#!/usr/bin/env bun
/**
 * ============================================================================
 * MemoryRetriever — Budgeted context retrieval over PAI's knowledge archive
 * ============================================================================
 *
 * PURPOSE:
 * Given a query string, searches all markdown files in MEMORY/KNOWLEDGE/
 * (People/, Companies/, Ideas/, Research/, Library/), ranks by BM25-lite
 * relevance, and returns verbatim excerpts of the top matches within a
 * token budget.
 *
 * USAGE:
 *   bun MemoryRetriever.ts "query string"                    # Search, return excerpts cut to budget
 *   bun MemoryRetriever.ts "query string" --top 5            # Return top 5 (default: 3)
 *   bun MemoryRetriever.ts "query string" --raw              # Return full excerpts, ignoring the budget
 *   bun MemoryRetriever.ts "query string" --budget 800       # Token budget for output (default: 500)
 *   bun MemoryRetriever.ts "query string" --domains Library  # Search only Library domain
 *   bun MemoryRetriever.ts "query string" --graph            # Expand results with 1-hop graph neighbors
 *   bun MemoryRetriever.ts --help                            # Show usage
 *
 * SEARCH:
 *   BM25-style keyword matching + tag co-occurrence scoring.
 *   No embeddings, no vector DB — pure markdown + YAML frontmatter.
 *
 * GRAPH EXPANSION (--graph):
 *   For each BM25 hit, walks 1-hop graph neighbors (typed-wikilink, related,
 *   wikilink) via KnowledgeGraphLib and merges them into results with a small
 *   edge-weight boost on top of their own BM25 score. Tag co-occurrence is no
 *   longer a traversable edge type (as of 2026-07-29 layer split); consumers
 *   that want tag-driven candidate generation must call `tagNeighbors()` from
 *   KnowledgeGraphLib directly and apply their own ranking. This retrieval
 *   path does NOT opt into tag-neighbor candidates because doing so would
 *   reintroduce the tag pollution that masked coverage gaps.
 *
 * COMPRESSION:
 *   None by a model. Excerpts are cut at a line or sentence end to fit --budget, never reworded.
 *   --raw returns them uncut.
 *
 * ORIGIN:
 *   Every result header states where the note came from (see originOf), read from frontmatter,
 *   never from the body. A note with no source field prints "origin: unknown".
 *
 * STORAGE:
 *   Reads MEMORY/KNOWLEDGE/{People,Companies,Ideas,Research,Library}/*.md
 *   NEVER writes or modifies files — read-only tool.
 * ============================================================================
 */

import { parseArgs } from "util";
import * as fs from "fs";
import * as path from "path";
import { buildGraph, type KnowledgeGraph } from "./KnowledgeGraphLib.js";

// ============================================================================
// Configuration
// ============================================================================

const HOME = process.env.HOME!;
const PAI_DIR = process.env.PAI_DIR || path.join(HOME, ".claude", "PAI");
const KNOWLEDGE_DIR = path.join(PAI_DIR, "MEMORY", "KNOWLEDGE");
const DOMAINS = ["People", "Companies", "Ideas", "Research", "Library", "Projects", "Architecture"];

// BM25 parameters
const BM25_K1 = 1.2;
const BM25_B = 0.75;

// Field bonuses, in BM25 term-frequency units (a body term saturates at K1 + 1 = 2.2).
// Each is multiplied by the term's IDF, so a common word earns almost nothing anywhere.
const TITLE_MATCH_WEIGHT = 1.0;
const TAG_MATCH_WEIGHT = 0.5;
const RELATED_MATCH_WEIGHT = 0.3;

// Words that carry no topic. Without this, question words dominate a short query.
const STOPWORDS = new Set(
  ("a an and are as at be been but by can could did do does for from had has have how i if in into is it its " +
   "me my of on or our should so than that the their them then there these they this to us was we were what " +
   "when where which who why will with would you your about after also any just more most not only other over " +
   "some such up use used using vs").split(" ")
);

// Defaults
const DEFAULT_TOP = 3;
const DEFAULT_BUDGET = 500;
const MAX_EXCERPT_CHARS = 2000;

// Graph expansion knobs
const GRAPH_NEIGHBORS_PER_ANCHOR = 3;
const GRAPH_EXPANSION_TOP = 5;
const GRAPH_EDGE_BOOST = 0.5;

// ============================================================================
// Types
// ============================================================================

interface Frontmatter {
  title?: string;
  type?: string;
  domain?: string;
  tags?: string[];
  related?: string[];
  [key: string]: unknown;
}

interface KnowledgeNote {
  filePath: string;
  frontmatter: Frontmatter;
  body: string;
  wordCount: number;
  /** Body term frequencies, same tokenizer as the query. */
  tf: Map<string, number>;
  /** Whole-word tokens of the title, tags, and related slugs plus wikilinks. */
  titleTerms: Set<string>;
  tagTerms: Set<string>;
  relatedTerms: Set<string>;
}

/** Corpus statistics BM25 needs: document frequency per term, note count, mean body length. */
interface CorpusIndex {
  df: Map<string, number>;
  n: number;
  avgDocLength: number;
}

interface ScoredNote {
  note: KnowledgeNote;
  score: number;
}

interface ResultEntry {
  note: KnowledgeNote;
  score: number;
  isGraph: boolean;
  graphEdgeLabel?: string;
}

// ============================================================================
// Frontmatter Parsing
// ============================================================================

function parseFrontmatter(content: string): { frontmatter: Frontmatter; body: string } {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return { frontmatter: {}, body: content };

  const result: Frontmatter = {};
  for (const line of match[1].split("\n")) {
    const colonIdx = line.indexOf(":");
    if (colonIdx > 0) {
      const key = line.substring(0, colonIdx).trim();
      let value: string | string[] = line.substring(colonIdx + 1).trim();
      if (typeof value === "string" && value.startsWith("[") && value.endsWith("]")) {
        value = value.slice(1, -1).split(",").map((s: string) => s.trim().replace(/['"]/g, ""));
      }
      result[key] = value;
    }
  }
  // The line parser above reads a block-style `sources:` list as empty; keep its URLs for originOf.
  const sourceList = match[1].match(/^sources:[ \t]*\n((?:[ \t]+.*(?:\n|$)|-.*(?:\n|$))+)/m);
  if (sourceList) result.sources = sourceList[1].match(/https?:\/\/[^\s"'<>)\],]+/g) ?? [];

  const body = content.substring(match[0].length).trim();
  return { frontmatter: result, body };
}

// ============================================================================
// File Discovery
// ============================================================================

/** All `.md` files under `dir`, recursively; skips `_`- and `.`-prefixed files and folders. */
function listMarkdown(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith("_") || entry.name.startsWith(".")) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listMarkdown(p));
    else if (entry.name.endsWith(".md")) out.push(p);
  }
  return out;
}

function asList(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : typeof v === "string" ? [v] : [];
}

function discoverNotes(domains: string[] = DOMAINS): KnowledgeNote[] {
  const notes: KnowledgeNote[] = [];

  for (const domain of domains) {
    const domainDir = path.join(KNOWLEDGE_DIR, domain);
    if (!fs.existsSync(domainDir)) continue;

    // Recursive: Projects/<project>/research/*.md and nested Research notes were invisible before.
    for (const filePath of listMarkdown(domainDir)) {
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        const { frontmatter, body } = parseFrontmatter(content);
        const bodyTokens = tokenize(body);
        const tf = new Map<string, number>();
        for (const t of bodyTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
        const wikiLinks = (body.match(/\[\[([^\]]+)\]\]/g) || []).map((l) => l.replace(/\[\[|\]\]/g, ""));
        notes.push({
          filePath,
          frontmatter,
          body,
          wordCount: bodyTokens.length,
          tf,
          titleTerms: new Set(tokenize(frontmatter.title || path.basename(filePath, ".md"))),
          tagTerms: new Set(asList(frontmatter.tags).flatMap(tokenize)),
          relatedTerms: new Set([...asList(frontmatter.related), ...wikiLinks].flatMap(tokenize)),
        });
      } catch {
        // Skip unreadable files
      }
    }
  }

  return notes;
}

function buildIndex(notes: KnowledgeNote[]): CorpusIndex {
  const df = new Map<string, number>();
  for (const n of notes) {
    const seen = new Set<string>([...n.tf.keys(), ...n.titleTerms, ...n.tagTerms]);
    for (const t of seen) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const avgDocLength = notes.reduce((sum, n) => sum + n.wordCount, 0) / Math.max(1, notes.length);
  return { df, n: notes.length, avgDocLength };
}

// ============================================================================
// BM25-lite Scoring
// ============================================================================

/** Lowercase alphanumeric runs, length ≥ 2, stopwords removed. Query and notes share it, so matches are whole words. */
function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

function computeBM25(
  termFreq: number,
  docLength: number,
  avgDocLength: number
): number {
  const tf = termFreq;
  const numerator = tf * (BM25_K1 + 1);
  const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLength / avgDocLength));
  return numerator / denominator;
}

/**
 * Okapi BM25 over the body, plus title/tag/related bonuses, every term weighted by IDF.
 * Before 2026-10-05 there was no IDF and matching was by substring, so "in" or "the" scored in
 * every note and long book titles won most queries (Recall@10 0.105 on the Gardener eval set).
 */
function scoreNote(
  note: KnowledgeNote,
  queryTerms: string[],
  index: CorpusIndex
): number {
  let score = 0;
  for (const term of new Set(queryTerms)) {
    const df = index.df.get(term) ?? 0;
    if (df === 0) continue;
    const idf = Math.log(1 + (index.n - df + 0.5) / (df + 0.5));

    let w = 0;
    const tf = note.tf.get(term) ?? 0;
    if (tf > 0) w += computeBM25(tf, note.wordCount, index.avgDocLength);
    if (note.titleTerms.has(term)) w += TITLE_MATCH_WEIGHT;
    if (note.tagTerms.has(term)) w += TAG_MATCH_WEIGHT;
    if (note.relatedTerms.has(term)) w += RELATED_MATCH_WEIGHT;
    score += idf * w;
  }
  return score;
}

// ============================================================================
// Excerpt Extraction
// ============================================================================

export function extractExcerpt(note: KnowledgeNote, queryTerms: string[]): string {
  const body = note.body;

  const sectionPriority = ["## Thesis", "## Background", "## Key Findings", "## Key Facts", "## Context", "## Evidence", "## Summary"];

  for (const header of sectionPriority) {
    const idx = body.indexOf(header);
    if (idx === -1) continue;

    const afterHeader = body.substring(idx + header.length);
    const nextHeader = afterHeader.search(/\n## /);
    const section = nextHeader > -1
      ? afterHeader.substring(0, nextHeader).trim()
      : afterHeader.substring(0, MAX_EXCERPT_CHARS).trim();

    if (section.length > 20) {
      return section.substring(0, MAX_EXCERPT_CHARS);
    }
  }

  // A bare heading isn't an excerpt: it is short and dense in query terms, so it used to beat the text under it.
  const paragraphs = body.split(/\n\n+/).filter((p) => p.trim().length > 30 && !/^#{1,6} [^\n]*$/.test(p.trim()));
  if (paragraphs.length === 0) return body.substring(0, MAX_EXCERPT_CHARS);

  let bestParagraph = paragraphs[0];
  let bestDensity = 0;

  for (const para of paragraphs) {
    const paraLower = para.toLowerCase();
    let hits = 0;
    for (const term of queryTerms) {
      const regex = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      const matches = paraLower.match(regex);
      if (matches) hits += matches.length;
    }
    const density = hits / para.split(/\s+/).length;
    if (density > bestDensity) {
      bestDensity = density;
      bestParagraph = para;
    }
  }

  return bestParagraph.substring(0, MAX_EXCERPT_CHARS);
}

// ============================================================================
// Fitting Excerpts to the Budget
// ============================================================================

/**
 * Fit an excerpt to the token budget by cutting it, never by rewording it. A small model used to compress
 * excerpts here, and it dropped credits: "the page claims X" came back as "X", even when told to keep them
 * (2026-12-26). Credit in the wording is what stops a planted claim being believed, so the words stay as written.
 */
export function fitToBudget(text: string, budget: number): string {
  const max = budget * 4;
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const cut = Math.max(head.lastIndexOf("\n"), ...[". ", "! ", "? "].map((e) => head.lastIndexOf(e) + 1));
  return `${head.slice(0, cut > max / 2 ? cut : max).trimEnd()} […]`;
}

// ============================================================================
// Graph Expansion
// ============================================================================

function expandWithGraph(
  scored: ScoredNote[],
  notes: KnowledgeNote[],
  activeDomains: string[],
  index: CorpusIndex,
  queryTerms: string[]
): ResultEntry[] {
  const graph: KnowledgeGraph = buildGraph(activeDomains);

  // Index notes by slug (basename without .md)
  const noteBySlug = new Map<string, KnowledgeNote>();
  for (const n of notes) {
    const slug = path.basename(n.filePath, ".md");
    noteBySlug.set(slug, n);
  }

  const bm25Slugs = new Set<string>(
    scored.map((s) => path.basename(s.note.filePath, ".md"))
  );

  // Collect graph candidates: slug -> { entry, score }
  const graphCandidates = new Map<string, ResultEntry>();

  for (const hit of scored) {
    const anchorSlug = path.basename(hit.note.filePath, ".md");

    // Gather neighbors: outgoing from anchor + inbound via pre-indexed map.
    // Pre-indexing was added in the 2026-07-29 layer split: O(E) per-anchor
    // scans don't scale as the curated-edge stream grows beyond ~10K nodes.
    const outgoing = graph.adjacency.get(anchorSlug) || [];
    const inbound = graph.incomingEdges.get(anchorSlug) || [];
    const neighborhood = [...outgoing, ...inbound];

    // Best edge per neighbor (highest weight wins)
    const bestEdgePerNeighbor = new Map<string, { neighborSlug: string; edge: typeof neighborhood[number] }>();
    for (const edge of neighborhood) {
      const neighborSlug = edge.from === anchorSlug ? edge.to : edge.from;
      if (neighborSlug === anchorSlug) continue;
      if (bm25Slugs.has(neighborSlug)) continue;
      const existing = bestEdgePerNeighbor.get(neighborSlug);
      if (!existing || edge.weight > existing.edge.weight) {
        bestEdgePerNeighbor.set(neighborSlug, { neighborSlug, edge });
      }
    }

    // Sort by edge weight desc, take top N per anchor
    const ranked = [...bestEdgePerNeighbor.values()].sort(
      (a, b) => b.edge.weight - a.edge.weight
    );

    let added = 0;
    for (const { neighborSlug, edge } of ranked) {
      if (added >= GRAPH_NEIGHBORS_PER_ANCHOR) break;
      const neighborNote = noteBySlug.get(neighborSlug);
      if (!neighborNote) continue;

      const bm25 = scoreNote(neighborNote, queryTerms, index);
      const finalScore = bm25 + edge.weight * GRAPH_EDGE_BOOST;
      const edgeLabel = edge.label ?? edge.edgeType;

      const existing = graphCandidates.get(neighborSlug);
      if (!existing || finalScore > existing.score) {
        graphCandidates.set(neighborSlug, {
          note: neighborNote,
          score: finalScore,
          isGraph: true,
          graphEdgeLabel: edgeLabel,
        });
      }
      added += 1;
    }
  }

  // Cap graph candidates at top GRAPH_EXPANSION_TOP by score
  const topGraph = [...graphCandidates.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, GRAPH_EXPANSION_TOP);

  // Compose final list: BM25 hits + graph candidates, sorted by score desc
  const bm25Entries: ResultEntry[] = scored.map((s) => ({
    note: s.note,
    score: s.score,
    isGraph: false,
  }));

  return [...bm25Entries, ...topGraph].sort((a, b) => b.score - a.score);
}

// ============================================================================
// Output Formatting
// ============================================================================

/**
 * Where a note's content came from. Ingested web text reads like the owner's own knowledge once it is a
 * note, so a planted false claim gets repeated as fact unless the result says it is external.
 */
export function originOf(fm: Record<string, unknown>): string {
  const clean = (v: unknown) => asList(v).join(", ").replace(/^["']|["']$/g, "").replace(/\s+/g, " ").trim();
  for (const key of ["source_url", "source", "sources", "url", "source_path"]) {
    const url = clean(fm[key]).match(/https?:\/\/[^\s"'<>)\],]+/)?.[0];
    if (url) return `external, web page, ${url.slice(0, 200)}`;
  }
  const file = clean(fm.source_path);
  if (file) return `file, ${path.basename(file).slice(0, 120)}`;
  const stated = clean(fm.source) || clean(fm.sources);
  if (stated) return `stated as "${stated.replace(/"/g, "'").slice(0, 120)}"`;
  return "unknown";
}

function formatResults(
  query: string,
  results: ResultEntry[],
  summaries: string[],
  totalSearched: number,
  domains: string[]
): string {
  const lines: string[] = [];

  lines.push(`\n  Memory Retrieval: "${query}"`);
  lines.push("  " + "-".repeat(45));

  if (results.length === 0) {
    lines.push("  No matching memories found.");
    lines.push("  " + "-".repeat(45));
    lines.push(`  Searched ${totalSearched} notes across ${domains.join(", ")}.`);
    return lines.join("\n");
  }

  for (let i = 0; i < results.length; i++) {
    const { note, score, isGraph, graphEdgeLabel } = results[i];
    const title = note.frontmatter.title || path.basename(note.filePath, ".md");
    const type = note.frontmatter.type || "unknown";
    const summary = summaries[i];
    const graphTag = isGraph ? ` [graph: ${graphEdgeLabel || "related"}]` : "";

    lines.push("");
    lines.push(`  [${title}] (type: ${type}, score: ${score.toFixed(1)}, origin: ${originOf(note.frontmatter)})${graphTag}`);

    const summaryLines = summary.split("\n");
    for (const sl of summaryLines) {
      lines.push(`     ${sl}`);
    }
  }

  lines.push("");
  lines.push("  " + "-".repeat(45));
  lines.push(`  Retrieved ${results.length} results from ${totalSearched} notes searched (domains: ${domains.join(", ")}).`);

  return lines.join("\n");
}

// ============================================================================
// Help
// ============================================================================

function printHelp(): void {
  console.log(`
MemoryRetriever — Budgeted context retrieval over PAI's knowledge archive

USAGE:
  bun MemoryRetriever.ts "query string"                    Search, return excerpts cut to budget
  bun MemoryRetriever.ts "query string" --top 5            Return top 5 (default: 3)
  bun MemoryRetriever.ts "query string" --raw              Return full excerpts, ignoring the budget
  bun MemoryRetriever.ts "query string" --budget 800       Token budget for output (default: 500)
  bun MemoryRetriever.ts "query string" --domains Library  Search only Library domain
  bun MemoryRetriever.ts "query string" --graph            Expand results with 1-hop graph neighbors
  bun MemoryRetriever.ts --help                            Show this help

OPTIONS:
  --top <N>          Number of results to return (default: ${DEFAULT_TOP})
  --raw              Return full excerpts, ignoring the budget
  --budget <N>       Token budget for the output (default: ${DEFAULT_BUDGET})
  --domains <D,...>  Comma-separated domains to search (default: all)
                     Valid: ${DOMAINS.join(", ")}
  --graph, -g        Expand results with 1-hop graph neighbors
  --help             Show this help message

SEARCH:
  BM25-style keyword matching + tag co-occurrence scoring.
  Searches MEMORY/KNOWLEDGE/{People,Companies,Ideas,Research,Library}/*.md

COMPRESSION:
  Excerpts are cut to the budget, never reworded.
  --raw skips this step and returns raw excerpt text.

EXAMPLES:
  bun MemoryRetriever.ts "security policy stanford"
  bun MemoryRetriever.ts "agent architecture" --top 5 --raw
  bun MemoryRetriever.ts "ai consciousness" --budget 1000
  bun MemoryRetriever.ts "memory retrieval" --graph --raw
`);
}

// ============================================================================
// Main
// ============================================================================

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      top: { type: "string", short: "t" },
      raw: { type: "boolean", short: "r", default: false },
      budget: { type: "string", short: "b" },
      domains: { type: "string", short: "d" },
      graph: { type: "boolean", short: "g", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
    strict: true,
  });

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  const query = positionals.join(" ").trim();
  if (!query) {
    console.error("Error: Query string required.\n");
    printHelp();
    process.exit(1);
  }

  const topN = values.top ? parseInt(values.top, 10) : DEFAULT_TOP;
  const raw = values.raw || false;
  const budget = values.budget ? parseInt(values.budget, 10) : DEFAULT_BUDGET;
  const useGraph = values.graph || false;

  let activeDomains = DOMAINS;
  if (values.domains) {
    const requested = values.domains.split(",").map((d) => d.trim());
    const invalid = requested.filter((d) => !DOMAINS.includes(d));
    if (invalid.length > 0) {
      console.error(`Error: Unknown domain(s): ${invalid.join(", ")}. Valid: ${DOMAINS.join(", ")}`);
      process.exit(1);
    }
    activeDomains = requested;
  }

  if (isNaN(topN) || topN < 1) {
    console.error("Error: --top must be a positive integer.");
    process.exit(1);
  }
  if (isNaN(budget) || budget < 50) {
    console.error("Error: --budget must be at least 50.");
    process.exit(1);
  }

  if (!fs.existsSync(KNOWLEDGE_DIR)) {
    console.error(`Error: Knowledge directory not found: ${KNOWLEDGE_DIR}`);
    process.exit(1);
  }

  const notes = discoverNotes(activeDomains);
  if (notes.length === 0) {
    console.log(`\n  Memory Retrieval: "${query}"`);
    console.log("  " + "-".repeat(45));
    console.log("  No knowledge notes found in archive.");
    process.exit(0);
  }

  const index = buildIndex(notes);

  const queryTerms = tokenize(query);
  if (queryTerms.length === 0) {
    console.error("Error: Query produced no searchable terms after tokenization.");
    process.exit(1);
  }

  // Score all notes (BM25)
  const scored: ScoredNote[] = notes
    .map((note) => ({ note, score: scoreNote(note, queryTerms, index) }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN);

  // Build final result set: BM25 only, or BM25 + graph expansion
  const entries: ResultEntry[] = useGraph
    ? expandWithGraph(scored, notes, activeDomains, index, queryTerms)
    : scored.map((s) => ({ note: s.note, score: s.score, isGraph: false }));

  // Extract excerpts for every entry (BM25 + graph alike)
  const excerpts = entries.map((e) => extractExcerpt(e.note, queryTerms));

  // Cut to budget, or keep full excerpts
  let summaries: string[];
  if (raw) {
    summaries = excerpts;
  } else {
    const perNoteBudget = Math.max(50, Math.floor(budget / Math.max(entries.length, 1)));
    summaries = entries.map((_, i) => fitToBudget(excerpts[i], perNoteBudget));
  }

  const output = formatResults(query, entries, summaries, notes.length, activeDomains);
  console.log(output);
}

// ============================================================================
// Entry Point
// ============================================================================

if (import.meta.main) {
  main().catch((err) => {
    console.error(`Fatal error: ${err.message}`);
    process.exit(1);
  });
}
