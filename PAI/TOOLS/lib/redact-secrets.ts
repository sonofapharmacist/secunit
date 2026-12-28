/**
 * Mask credentials in shell commands and output before they leave memory: into a model prompt,
 * a file under MEMORY/, or anything git-tracked. Best effort by pattern; it keeps the shape
 * (`Authorization: Bearer [REDACTED]`) so a redacted command still reads as a runbook step.
 *
 * Callers: the tool loggers (hooks/Tool{Activity,Failure}Tracker) and FailureCapture.
 * Redact values before JSON.stringify: an escaped newline glues an `n` onto the next token
 * and the word boundary these rules rely on is gone. `redactDeep` does that.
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
  [/\b(?:sk-(?:ant-|proj-|or-v1-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|nvapi-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{20,}|tvly-[A-Za-z0-9-]{16,}|AGE-SECRET-KEY-1[A-Z0-9]{40,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, R],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, R],
]

export function redactSecrets(s: string): string {
  let out = s
  for (const [re, to] of RULES) out = out.replace(re, to)
  return out
}

/**
 * Keys whose value is an opaque credential: no string pattern can recognise it, so the
 * key name is the only signal. Mirrors the assignment rule in RULES (same `token(?!s)`,
 * so `max_tokens` is not a secret).
 */
const SENSITIVE_KEY = /token(?!s)|secret|passw(?:or)?d|pwd|api[_-]?key|access[_-]?key|private[_-]?key|authorization/i

/** Authorization header values keep their scheme: "Bearer xyz" -> "Bearer [REDACTED]". */
const AUTH_SCHEME = /^(bearer|basic|token|bot)(\s+)/i

/** Only a whole-value reference ($TOKEN, ${TOKEN}). A password can start with "$" too. */
const ENV_REF = /^\$(?:[A-Z_][A-Z0-9_]*|\{[A-Z_][A-Z0-9_]*\})$/

function redactKeyedValue(k: string, x: unknown): unknown {
  if (typeof x !== "string" || !SENSITIVE_KEY.test(k)) return redactDeep(x)
  // Env-var references and already-masked values keep their shape; redactSecrets passes them through.
  if (x === "" || x === R || ENV_REF.test(x)) return redactSecrets(x)
  const scheme = AUTH_SCHEME.exec(x)
  return scheme && /authorization/i.test(k) ? `${scheme[1]}${scheme[2]}${R}` : R
}

/** Redact every string inside a JSON-like value, object keys included. */
export function redactDeep<T>(v: T): T {
  if (typeof v === "string") return redactSecrets(v) as T
  if (Array.isArray(v)) return v.map(redactDeep) as T
  if (v && typeof v === "object")
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [redactSecrets(k), redactKeyedValue(k, x)])) as T
  return v
}

/** Longer than any credential we mask, so one that straddles the cut is still seen whole. */
const SLACK = 8192

/** Redact, then truncate. Only looks a little past `max`, so a huge value costs nothing. */
export function redactPreview(s: string, max: number, suffix = "..."): string {
  const out = redactSecrets(s.length > max + SLACK ? s.slice(0, max + SLACK) : s)
  return out.length > max || s.length > max + SLACK ? out.slice(0, max) + suffix : out
}

/** `redactPreview` of a value's JSON. Long strings are clipped before redaction for speed. */
export function redactJsonPreview(v: unknown, max: number): string {
  const clip = (x: unknown): unknown =>
    typeof x === "string" ? (x.length > max + SLACK ? x.slice(0, max + SLACK) : x)
    : Array.isArray(x) ? x.map(clip)
    : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, y]) => [k, clip(y)]))
    : x
  const raw = JSON.stringify(redactDeep(clip(v)))
  return raw.length > max ? raw.slice(0, max) + "..." : raw
}
