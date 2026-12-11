/**
 * Fallback filter for skill-routing YAML that doesn't parse (release.ts buildSkillRouting).
 *
 * Drops `- name: <work-client skill>` list items line by line. An item runs until the next
 * non-blank line indented no deeper than its `-`, so nested lists inside it (`triggers:`
 * followed by `- foo`) are dropped with it (review finding b4c11152). Then it re-parses the
 * result and refuses it if any work-client name survived. The line regex can't
 * cover every YAML spelling (quotes, key order, flow style), so the parsed check
 * is what makes this fail closed: an unrecognized spelling yields null, and the
 * caller ships the empty-skills doc instead (review finding dc92b2a8).
 */
import { parse as parseYaml } from 'yaml'

const NAME_LINE = /^\s*-\s+name:\s*["']?([^"'\s#]+)["']?/

export function filterSkillRoutingLines(raw: string, workClientSkills: Set<string>): string | null {
  const out: string[] = []
  let skipIndent = -1 // indent of the dropped item's `-`; -1 when not skipping
  for (const line of raw.split('\n')) {
    const indent = line.length - line.trimStart().length
    if (skipIndent >= 0 && line.trim() !== '' && indent <= skipIndent) skipIndent = -1
    const name = line.match(NAME_LINE)?.[1]
    if (skipIndent < 0 && name && workClientSkills.has(name)) skipIndent = indent
    if (skipIndent < 0) out.push(line)
  }
  const filtered = out.join('\n')
  let doc: any
  try { doc = parseYaml(filtered) } catch { return null }
  return leakedSkillNames(doc, workClientSkills).length ? null : filtered
}

/** Every work-client skill name still present anywhere in a parsed doc. */
export function leakedSkillNames(doc: unknown, workClientSkills: Set<string>): string[] {
  const found = new Set<string>()
  const walk = (v: unknown) => {
    if (typeof v === 'string') { if (workClientSkills.has(v.trim())) found.add(v.trim()) }
    else if (Array.isArray(v)) v.forEach(walk)
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { if (workClientSkills.has(k)) found.add(k); walk(x) }
  }
  walk(doc)
  return [...found]
}
