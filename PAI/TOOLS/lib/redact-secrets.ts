/**
 * Mask credentials in shell commands and output before they leave memory: into a model prompt,
 * a file under MEMORY/, or anything git-tracked. Best effort by pattern; it keeps the shape
 * (`Authorization: Bearer [REDACTED]`) so a redacted command still reads as a runbook step.
 *
 * First caller: the H6 runbook spike (review finding dd9e1c59).
 */

const R = "[REDACTED]"

const RULES: Array<[RegExp, string]> = [
  // PEM private keys, whole block.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, R],
  // Authorization / API-key style headers: keep the header and scheme, mask the value.
  // The scheme lookahead stops backtracking from treating "Bearer" itself as the value of `Bearer $TOKEN`.
  [/\b(authorization\s*:\s*(?:(?:bearer|basic|token|bot)\s+)?)(?!\$|(?:bearer|basic|token|bot)\b)[^\s'"\\]+/gi, `$1${R}`],
  [/\b((?:x-)?(?:api|auth)[-_]?(?:key|token)\s*:\s*)(?!\$)[^\s'"\\]+/gi, `$1${R}`],
  // Credentials in URLs: scheme://user:pass@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/'"]+:)[^\s@/'"]+@/gi, `$1${R}@`],
  // curl -u user:pass (only in a curl command: `date -u +%H:%M` is not a credential)
  [/(\bcurl\b[^|;&\n]*?\s-u\s+['"]?[^\s:'"]+:)[^\s'"]+/g, `$1${R}`],
  // Flags: --password x, --token=x, --api-key x, --secret x
  [/(--(?:[a-z0-9-]*-)?(?:password|passwd|token|secret|api-?key)(?:=|\s+))(['"]?)[^\s'"]+\2/gi, `$1$2${R}$2`],
  // Assignments and query params: FOO_TOKEN=x, password=x, ?api_key=x
  [/\b([A-Za-z0-9_]*(?:token(?!s)|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key)[A-Za-z0-9_]*\s*[=:]\s*)(['"]?)(?!\$|\[REDACTED)[^\s'"&;|]+\2/gi, `$1$2${R}$2`],
  // Well-known token shapes, anywhere.
  [/\b(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, R],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, R],
]

export function redactSecrets(s: string): string {
  let out = s
  for (const [re, to] of RULES) out = out.replace(re, to)
  return out
}
