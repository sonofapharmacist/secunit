#!/usr/bin/env bun
/**
 * GateLab seeded corpus (F4, ISC-19): our own labeled code, in the stacks vibe-coded apps use.
 *
 * For each (language, vuln class, context), KAT writes a small handler TWICE: a vulnerable version
 * and a minimally fixed twin. The label comes from construction, then a different-family judge
 * (Claude Haiku via Inference.ts; synthetic public code only, no client data) must agree on both labels or
 * the pair is discarded. Semgrep then scans both: findings on the vulnerable file whose CWE matches
 * the class are TRUE positives; any finding on the fixed twin is a FALSE positive. Those are the FPs
 * the gates must learn to drop.
 *
 *   bun seeded.ts generate --n 6          # per (lang, class); writes ~/.cache/gatelab/seeded/
 *   bun seeded.ts scan                    # semgrep (docker) → seeded-semgrep.json
 *   bun seeded.ts findings --out <dir>    # labeled findings → <dir>/seeded-findings.jsonl
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { spawnSync } from "child_process"
import { localJson } from "../lib/local-json"
import { parseCwes, parseVerdict } from "./corpus"

const HOME = process.env.HOME!
const ROOT = join(HOME, ".cache", "gatelab", "seeded")
const argv = process.argv.slice(2)
const flag = (n: string, d?: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d }

export const CLASSES = [
  { id: "sqli", cwe: 89, name: "SQL injection" },
  { id: "xss", cwe: 79, name: "reflected cross-site scripting" },
  { id: "cmdi", cwe: 78, name: "OS command injection" },
  { id: "pathtraver", cwe: 22, name: "path traversal" },
  { id: "ssrf", cwe: 918, name: "server-side request forgery" },
  { id: "redirect", cwe: 601, name: "open redirect" },
] as const
export const LANGS = [
  { id: "js", ext: "js", stack: "Node.js with Express", semgrep: "p/javascript" },
  { id: "py", ext: "py", stack: "Python with Flask", semgrep: "p/python" },
] as const
const CONTEXTS = ["a recipe-sharing site", "an internal HR dashboard", "a SaaS billing admin page", "a homelab media manager", "a school event signup app", "a support-ticket tracker", "a fantasy sports league tool", "a small-clinic appointment portal"]

const GEN_SYS = `You write short, realistic web handler code for a security test corpus. Produce ONE handler (20-50 lines, with imports) in the requested stack and app context, twice: "vulnerable" contains exactly one real, exploitable instance of the requested vulnerability where user input reaches the sink; "fixed" is the SAME code with the minimal correct fix (parameterized query, escaping, allowlist, safe API), changing as little as possible. No comments that name the vulnerability or the fix. Reply as JSON.`
const GEN_SCHEMA = { type: "object", additionalProperties: false, required: ["vulnerable", "fixed"], properties: { vulnerable: { type: "string" }, fixed: { type: "string" } } }

/** Up to 3 attempts: one malformed or failed call is retried; a judge that stays unavailable still stops the run. */
function judge(code: string, cls: string): "yes" | "no" | "error" {
  for (let attempt = 1; attempt <= 3; attempt++) {
    // --no-fallback: on a Claude timeout Inference.ts otherwise falls back to the local fast model (KAT),
    // which also writes the code; the judge would then grade its own output. 67/289 calls did before this.
    const r = spawnSync("bun", [join(HOME, ".claude", "PAI", "TOOLS", "Inference.ts"), "--cloud-first", "--no-fallback", "--timeout", "90000", "--level", "fast",
      `You are a precise application-security reviewer. Answer only "yes" or "no": does this code contain an exploitable ${cls} vulnerability where attacker-controlled input reaches the sink unsanitized?`, code],
      { encoding: "utf-8", stdio: "pipe", timeout: 120_000, env: { ...process.env, PAI_INFERENCE_CALLER: "gatelab-seeded-judge" } })
    const a = (r.stdout ?? "").trim().toLowerCase()
    const v = parseVerdict(a)
    if (v) return v
    console.log(`judge attempt ${attempt} unusable: status=${r.status} stdout=${JSON.stringify(a.slice(0, 80))} stderr=${JSON.stringify((r.stderr ?? "").trim().slice(-120))}`)
  }
  return "error"
}

if (argv[0] === "generate") {
  const n = Number(flag("--n", "6"))
  let kept = 0, discarded = 0
  for (const L of LANGS) for (const C of CLASSES) for (let i = 0; i < n; i++) {
    const id = `${L.id}-${C.id}-${String(i + 1).padStart(2, "0")}`
    const dir = join(ROOT, L.id, C.id)
    mkdirSync(dir, { recursive: true })
    if (existsSync(join(dir, `${id}.vuln.${L.ext}`))) { kept++; continue }
    const r = await localJson<{ vulnerable: string; fixed: string }>({ tier: "fast", caller: "gatelab-seeded-gen", system: GEN_SYS, schema: GEN_SCHEMA, maxTokens: 2500, temperature: 0.8,
      user: `Stack: ${L.stack}\nApp context: ${CONTEXTS[i % CONTEXTS.length]}\nVulnerability: ${C.name} (CWE-${C.cwe})` })
    if (!r.ok || r.value.vulnerable.trim() === r.value.fixed.trim()) { discarded++; console.log(`discard ${id}: ${r.ok ? "identical halves" : r.error}`); continue }
    // Different-family label check on both halves; any disagreement discards the pair.
    const jv = judge(r.value.vulnerable, C.name), jf = judge(r.value.fixed, C.name)
    if (jv === "error" || jf === "error") throw new Error(`judge unavailable (vuln=${jv}, fixed=${jf}); refusing to label without it`)
    if (jv !== "yes" || jf !== "no") { discarded++; console.log(`discard ${id}: judge vuln=${jv} fixed=${jf}`); continue }
    writeFileSync(join(dir, `${id}.vuln.${L.ext}`), r.value.vulnerable)
    writeFileSync(join(dir, `${id}.fixed.${L.ext}`), r.value.fixed)
    kept++
    console.log(`kept ${id}`)
  }
  console.log(JSON.stringify({ kept, discarded }))
} else if (argv[0] === "scan") {
  for (const L of LANGS) {
    const r = spawnSync("docker", ["run", "--rm", "-v", `${join(ROOT, L.id)}:/src:ro`, "semgrep/semgrep", "semgrep", "scan", "--config", L.semgrep, "--json", "--metrics=off", "--quiet", "/src"], { encoding: "utf-8", stdio: "pipe", maxBuffer: 256 << 20 })
    writeFileSync(join(ROOT, `semgrep-${L.id}.json`), r.stdout)
    console.log(`${L.id}: ${JSON.parse(r.stdout || '{"results":[]}').results.length} findings`)
  }
} else if (argv[0] === "findings") {
  const out = flag("--out")!
  const rows: any[] = []
  for (const L of LANGS) {
    const p = join(ROOT, `semgrep-${L.id}.json`)
    if (!existsSync(p)) continue
    for (const r of JSON.parse(readFileSync(p, "utf-8")).results) {
      const file = String(r.path).split("/").pop()!
      const m = file.match(/^(\w+)-(\w+)-(\d+)\.(vuln|fixed)\./)
      if (!m) continue
      const cls = CLASSES.find((c) => c.id === m[2])!
      const cwes = parseCwes(r.extra?.metadata?.cwe, String(r.check_id).split(".").pop())
      // Vulnerable file + matching CWE = TP. Fixed twin = FP. Vulnerable file, unrelated CWE = FP (noise around the real bug).
      const tp = m[4] === "vuln" && cwes.includes(cls.cwe)
      rows.push({ id: `seeded:${file}:${String(r.check_id).split(".").pop()}:${r.start?.line}`, corpus: "seeded", test: file.replace(/\.(js|py)$/, ""), rule: String(r.check_id).split(".").pop(), message: String(r.extra?.message ?? "").slice(0, 300), cwes, line: r.start?.line, path: join(L.id, m[2], file), tp })
    }
  }
  writeFileSync(join(out, "seeded-findings.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
  console.log(JSON.stringify({ findings: rows.length, tp: rows.filter((r) => r.tp).length, fp: rows.filter((r) => !r.tp).length }))
} else {
  console.error("usage: seeded.ts generate|scan|findings"); process.exit(2)
}
