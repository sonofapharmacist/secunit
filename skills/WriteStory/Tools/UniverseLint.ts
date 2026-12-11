#!/usr/bin/env bun
// UniverseLint: deterministic checks of a draft against a universe bible's ```lint block.
// Usage: bun UniverseLint.ts <bible.md> <draft.txt> [--format card|brief|headline]
// Exit 0 = no FAIL (WARNs may exist), 1 = at least one FAIL, 2 = usage/config error.

type Entity = { aliases?: string[]; traits?: string[] };
type Gag = { game: string; props: string[]; last?: string };
type LintCfg = {
  entities: Record<string, Entity>;
  deny?: string[];                       // regexes for real names that must never appear
  gags?: Record<string, Gag>;
  maxWords?: Record<string, number>;     // per format
  newNameSuffixes?: string[];            // words that make an unknown capitalized name look like a brand
};

const [biblePath, draftPath, ...rest] = process.argv.slice(2);
if (!biblePath || !draftPath) {
  console.error("usage: bun UniverseLint.ts <bible.md> <draft.txt> [--format card|brief|headline]");
  process.exit(2);
}
const fmtIdx = rest.indexOf("--format");
const format = fmtIdx >= 0 ? rest[fmtIdx + 1] : undefined;

const bible = await Bun.file(biblePath).text();
const block = bible.match(/```lint\s*\n([\s\S]*?)\n```/);
if (!block) { console.error(`no \`\`\`lint block in ${biblePath}`); process.exit(2); }
let cfg: LintCfg;
try { cfg = JSON.parse(block[1]); } catch (e) { console.error(`lint block is not valid JSON: ${e}`); process.exit(2); }

const draft = await Bun.file(draftPath).text();
const findings: { level: "FAIL" | "WARN" | "INFO"; check: string; msg: string }[] = [];
const seen = new Set<string>();
const add = (level: "FAIL" | "WARN" | "INFO", check: string, msg: string) => { const k = check + msg; if (!seen.has(k)) { seen.add(k); findings.push({ level, check, msg }); } };
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const has = (text: string, phrase: string) => new RegExp(`(^|\\W)${esc(phrase)}(\\W|$)`, "i").test(text);

// 1. Real-target deny list
for (const pat of cfg.deny ?? []) {
  const m = draft.match(new RegExp(pat, "i"));
  if (m) add("FAIL", "real-target", `deny-listed name "${m[0]}" (pattern /${pat}/)`);
}

// 2. Trait ownership: a trait phrase in a sentence that names another entity but not its owner
const names = (e: string) => [e, ...(cfg.entities[e].aliases ?? [])];
const sentences = draft.split(/(?<=[.!?]["”’')]*)\s+|\n+/).filter((s) => s.trim());
for (const [owner, ent] of Object.entries(cfg.entities)) {
  for (const trait of ent.traits ?? []) {
    sentences.forEach((s, i) => {
      if (!has(s, trait)) return;
      // window = this sentence + the two before it, so "His ..." still resolves to the last-named entity
      const win = sentences.slice(Math.max(0, i - 2), i + 1).join(" ");
      const ownerHere = names(owner).some((n) => has(win, n));
      const others = Object.keys(cfg.entities).filter((o) => o !== owner && names(o).some((n) => has(win, n)));
      if (!ownerHere && others.length) add("FAIL", "trait-owner", `"${trait}" belongs to ${owner} but appears near ${others.join(", ")}: "${s.trim().slice(0, 120)}"`);
    });
  }
}

const known = new Set(Object.keys(cfg.entities).flatMap(names).map((n) => n.toLowerCase()));

// 3. New brand-like names not in the ledger: must be obviously fake (human judgment)
const suffixes = cfg.newNameSuffixes ?? ["AI", "Labs", "Cyber", "Systems", "Technologies", "Networks", "Vault", "Shield", "Guard", "Sentinel", "Analytics", "Inc", "Corp"];
const brandRe = new RegExp(`\\b((?:[A-Z][\\w-]*\\s){1,3}(?:${suffixes.map(esc).join("|")}))\\b`, "g");
for (const m of draft.matchAll(brandRe)) {
  const nm = m[1].trim();
  if (![...known].some((k) => k.includes(nm.toLowerCase()) || nm.toLowerCase().includes(k)))
    add("WARN", "new-name", `"${nm}" is not in the ledger. Is it obviously fake (pun/absurd), or could it be a real company?`);
}

// 4. Running gags (UCB game): report each use with its game and last heighten
for (const [gag, g] of Object.entries(cfg.gags ?? {})) {
  const hits = g.props.filter((p) => new RegExp(p, "i").test(draft));
  if (hits.length) add("WARN", "gag", `uses "${gag}" (game: ${g.game}). Last heighten: ${g.last ?? "none recorded"}. Does this heighten it? If not, cut it.`);
}

// 5. Length
const words = draft.trim().split(/\s+/).filter(Boolean).length;
const limit = format ? cfg.maxWords?.[format] : undefined;
if (limit !== undefined) {
  if (words > limit) add("FAIL", "length", `${words} words > ${format} limit ${limit}`);
  else add("INFO", "length", `${words} words (limit ${limit})`);
} else add("INFO", "length", `${words} words`);

for (const f of findings) console.log(`${f.level.padEnd(4)}  ${f.check.padEnd(14)} ${f.msg}`);
const fails = findings.filter((f) => f.level === "FAIL").length;
const warns = findings.filter((f) => f.level === "WARN").length;
console.log(`\n${fails ? "FAIL" : "PASS"}: ${fails} fail, ${warns} warn`);
process.exit(fails ? 1 : 0);
