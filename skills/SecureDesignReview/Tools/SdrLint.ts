#!/usr/bin/env bun
/**
 * SdrLint — structure checks for SDR reports, and a vague-claims pass for design docs.
 *
 *   bun SdrLint.ts report <SDR.md>   # errors → exit 1; warnings print but pass
 *   bun SdrLint.ts design <design.md> # lists vague security claims to ask about; always exit 0
 *
 * Checks form, not judgment: a clean report can still be a bad review. Rules: ../ReportTemplate.md.
 */
import { readFileSync } from "fs"

export const RANKS = ["Must", "Ought", "Should"] as const
export const STATUSES = ["proposed", "agreed", "declined", "accepted-risk", "resolved"] as const
const FIELDS = ["Where", "Threat", "Why it matters", "Options", "Status"] as const
const STRIDE_WORD = /\b(spoofing|tampering|repudiation|information disclosure|denial of service|elevation of privilege)\b/i
const STRIDE_LETTERS = /^\s*[STRIDE](\s*[\/,+&]\s*[STRIDE])*\s*[:—–-]/

export type Finding = { id: string; rank: string; title: string; body: string; fields: Record<string, string> }
export type LintResult = { errors: string[]; warnings: string[]; findings: Finding[] }

/** Split into `## ` sections keyed by lower-cased heading; "_head" holds text before the first one. */
function sections(md: string): Map<string, string> {
  const out = new Map<string, string>()
  let key = "_head"
  let buf: string[] = []
  for (const line of md.split("\n")) {
    const m = line.match(/^##\s+(.+?)\s*$/)
    if (m && !line.startsWith("###")) {
      out.set(key, buf.join("\n"))
      key = m[1].toLowerCase()
      buf = []
    } else buf.push(line)
  }
  out.set(key, buf.join("\n"))
  return out
}

const section = (s: Map<string, string>, prefix: string) => [...s.entries()].find(([k]) => k.startsWith(prefix))?.[1]
const bullets = (text: string) => text.split("\n").filter((l) => /^[-*]\s+\S/.test(l))
const words = (t: string) => t.split(/\s+/).filter(Boolean).length

export function parseFindings(findingsText: string): Finding[] {
  const out: Finding[] = []
  const blocks = findingsText.split(/^(?=###\s+)/m).filter((b) => b.startsWith("###"))
  for (const b of blocks) {
    const head = b.split("\n")[0]
    const m = head.match(/^###\s+(F\d+)\s*\[(\w+)\]\s*(.*)$/)
    const fields: Record<string, string> = {}
    for (const f of FIELDS) {
      const fm = b.match(new RegExp(`^[-*]\\s+\\*\\*${f}:\\*\\*\\s*(.*)$`, "mi"))
      if (fm) fields[f] = fm[1].trim()
    }
    out.push({ id: m?.[1] ?? head.replace(/^###\s+/, "").slice(0, 40), rank: m?.[2] ?? "", title: m?.[3]?.trim() ?? "", body: b, fields })
  }
  return out
}

export function lintReport(md: string): LintResult {
  const errors: string[] = []
  const warnings: string[] = []
  const s = sections(md)
  const head = s.get("_head") ?? ""

  if (!/^\*\*Verdict:\*\*\s*[^\s<]/m.test(md)) errors.push("missing **Verdict:** line (one-sentence overall appraisal)")
  for (const req of ["scope", "assumptions", "security rests on", "findings"]) {
    if (section(s, req) === undefined) errors.push(`missing section: ## ${req.replace(/\b\w/g, (c) => c.toUpperCase())}`)
  }

  const findings = parseFindings(section(s, "findings") ?? "")
  const declinedText = section(s, "recommendations declined") ?? ""

  if (findings.length === 0 && bullets(section(s, "security rests on") ?? "").length === 0) {
    errors.push('no findings and "Security rests on" lists nothing; a clean verdict must name the protections security depends on')
  }

  for (const f of findings) {
    const where = `${f.id}`
    if (!/^F\d+$/.test(f.id)) { errors.push(`finding heading must look like "### F1 [Must] title": got "${f.id}"`); continue }
    if (!(RANKS as readonly string[]).includes(f.rank)) errors.push(`${where}: rank "${f.rank}" is not Must, Ought or Should`)
    if (!f.title) errors.push(`${where}: missing title`)
    for (const field of FIELDS) if (!f.fields[field]) errors.push(`${where}: missing **${field}:**`)
    const threat = f.fields["Threat"]
    if (threat && !STRIDE_LETTERS.test(threat) && !STRIDE_WORD.test(threat)) errors.push(`${where}: Threat names no STRIDE category`)
    // The status keyword leads; evidence may follow after any punctuation ("resolved: option 1 (…)").
    const status = (f.fields["Status"] ?? "").toLowerCase().match(/^[a-z-]+/)?.[0] ?? ""
    if (f.fields["Status"] && !(STATUSES as readonly string[]).includes(status)) errors.push(`${where}: status "${f.fields["Status"]}" not one of ${STATUSES.join(", ")}`)
    if (status === "declined" && !new RegExp(`\\b${f.id}\\b`).test(declinedText)) errors.push(`${where}: declined but absent from ## Recommendations Declined`)
    if (status === "accepted-risk" && !/Revisit if:/i.test(f.body)) errors.push(`${where}: accepted-risk without a "Revisit if:" trigger`)
    const opts = (f.fields["Options"] ?? "").match(/\(\d+\)/g)?.length ?? 0
    if ((f.rank === "Must" || f.rank === "Ought") && f.fields["Options"] && opts < 2) warnings.push(`${where}: ${f.rank} finding offers ${opts || "fewer than 2"} numbered option(s); offer at least two`)
  }

  for (const b of bullets(section(s, "accepted risks") ?? "")) {
    if (!/Revisit if:/i.test(b)) errors.push(`accepted risk without "Revisit if:" trigger: ${b.slice(0, 70)}`)
  }

  const signedOff = /\*\*Status:\*\*\s*signed off/i.test(head)
  if (signedOff) {
    const open = findings.filter((f) => /^(proposed|agreed)\b/i.test(f.fields["Status"] ?? ""))
    if (open.length) errors.push(`signed off with open findings: ${open.map((f) => f.id).join(", ")}`)
  }

  const avg = (r: string) => { const xs = findings.filter((f) => f.rank === r).map((f) => words(f.body)); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null }
  const must = avg("Must"), should = avg("Should")
  if (must !== null && should !== null && should > must) warnings.push(`average Should finding (${Math.round(should)} words) is longer than average Must (${Math.round(must)}); spend ink by priority`)

  return { errors, warnings, findings }
}

// Blanket security claims that usually mean nobody worked out the details (Kohnfelder ch. 7, "Documentation Is Essential").
const VAGUE: [RegExp, string][] = [
  [/\b(stored?|stores|kept|handled?|transmitted|managed)\s+(securely|safely)\b/i, "says 'securely' without saying how"],
  [/\bsecure(ly)?\s+(storage|manner|connection|channel|fashion|way)\b/i, "'secure X' without a mechanism"],
  [/\b(industry|bank|military)[- ]?(standard|grade)\b/i, "appeal to a standard instead of naming it"],
  [/\b(security )?best practices\b/i, "'best practices' without naming them"],
  [/\bproperly\s+(sanitiz|validat|secur|escap|authenticat|authoriz)\w*/i, "'properly' without the rule"],
  [/\bsanitiz\w*\s+(all\s+)?(user\s+)?inputs?\b/i, "input sanitizing without an allowlist or encoding context"],
  [/\bonly\s+authori[sz]ed\s+(users|people|staff|personnel)\b/i, "who is authorized, and where is it enforced?"],
  [/\b(fully|robustly|highly)\s+secure\b|\brobust security\b|\bhardened\b/i, "strength claim without specifics"],
  [/\bcompliant with\b|\bcompliance with\b/i, "compliance claim; which controls does the design itself provide?"],
]
// Only claim-shaped mentions ("is encrypted", "we encrypt"), not prose like "querying encrypted data".
const ENCRYPT_CLAIM = /\b(is|are|be|been|gets?)\s+encrypted\b|\bencrypted\s+(at rest|in transit|over|connection|channel|storage|by default)\b|\b(we|it|they|system|service|app|server|client)\s+encrypts?\b|\buses?\s+encryption\b|\bencryption\s+(is|will be)\s+(used|applied|enabled)\b/i
const CRYPTO_SPECIFIC = /\b(AES|ChaCha|GCM|RSA|ECDSA|Ed25519|X25519|TLS\s*1\.[23]|mTLS|KMS|HSM|libsodium|PGP|bcrypt|argon2|scrypt|PBKDF2|key (management|rotation|custody|hierarchy)|keys? (are |is )?(held|stored|kept|owned|managed)|envelope)\b/i
const KEY_FOLLOWUP = /^\s*(the\s+)?(encryption\s+)?keys?\b/i

export function vagueClaims(md: string): { line: number; why: string; text: string }[] {
  const out: { line: number; why: string; text: string }[] = []
  const lines = md.split("\n")
  const flagged = new Set<number>()
  lines.forEach((text, i) => {
    for (const [re, why] of VAGUE) if (re.test(text)) { out.push({ line: i + 1, why, text: text.trim() }); flagged.add(i); return }
  })
  // Encryption claims are judged per sentence (wrapped lines rejoined within a paragraph). Specifics count
  // in the claim's own sentence, or in the next sentence only when it opens by talking about the keys.
  for (let p = 0; p < lines.length; ) {
    if (!lines[p].trim()) { p++; continue }
    let end = p
    while (end < lines.length && lines[end].trim()) end++
    const starts: number[] = []
    let text = ""
    for (let i = p; i < end; i++) { starts.push(text.length); text += lines[i].trim() + " " }
    const sentences = [...text.matchAll(/[^.!?]+[.!?]*/g)]
    sentences.forEach((s, k) => {
      const next = sentences[k + 1]?.[0] ?? ""
      if (!ENCRYPT_CLAIM.test(s[0]) || CRYPTO_SPECIFIC.test(s[0])) return
      if (KEY_FOLLOWUP.test(next) && CRYPTO_SPECIFIC.test(next)) return
      const at = s.index! + s[0].search(/encrypt/i)
      let li = 0
      while (li + 1 < starts.length && starts[li + 1] <= at) li++
      if (flagged.has(p + li)) return
      out.push({ line: p + li + 1, why: "encryption claimed with no algorithm, protocol or key custody named", text: s[0].trim() })
    })
    p = end
  }
  return out.sort((a, b) => a.line - b.line)
}

if (import.meta.main) {
  const [mode, path] = process.argv.slice(2)
  if (!path || (mode !== "report" && mode !== "design")) {
    console.error("usage: SdrLint.ts report|design <file.md>")
    process.exit(2)
  }
  const md = readFileSync(path, "utf-8")
  if (mode === "design") {
    const hits = vagueClaims(md)
    for (const h of hits) console.log(`L${h.line}: ${h.why}\n    ${h.text.slice(0, 160)}`)
    console.log(`${hits.length} vague claim(s): questions for Stage 2, not findings`)
    process.exit(0)
  }
  const r = lintReport(md)
  for (const e of r.errors) console.log(`ERROR  ${e}`)
  for (const w of r.warnings) console.log(`WARN   ${w}`)
  const by = (k: string) => r.findings.filter((f) => f.rank === k).length
  console.log(`${r.findings.length} finding(s): ${by("Must")} Must, ${by("Ought")} Ought, ${by("Should")} Should; ${r.errors.length} error(s), ${r.warnings.length} warning(s)`)
  process.exit(r.errors.length ? 1 : 0)
}
