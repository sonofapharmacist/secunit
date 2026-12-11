/**
 * local-json — one schema-constrained chat call to a llama-server on your-inference-host, logged with a caller.
 *
 * The same direct-call shape as prefilter-cascade's local leg (`content` only, never
 * `reasoning_content`), for jobs that have no cloud leg: the caller decides what a failure
 * means (Night Watch ships raw facts, Nudge skips the day, GateLab records "error" = keep).
 *
 * Base URL: PAI_CONFIG.yaml `ollama.base_url` with the port swapped per tier, overridable by env.
 */
import { appendFileSync, readFileSync } from "fs"
import { join } from "path"

const HOME = process.env.HOME ?? ""
const PAI = process.env.PAI_DIR ?? join(HOME, ".claude", "PAI")

export const TIERS = {
  standard: { port: "11434", model: "qwen3_next_80b_a3b" },
  fast: { port: "11436", model: "kat_coder_v25_apex" },
} as const
export type Tier = keyof typeof TIERS

export function ubullmBaseUrl(tier: Tier, env: NodeJS.ProcessEnv = process.env, configPath = join(PAI, "USER", "Config", "PAI_CONFIG.yaml")): string {
  const override = tier === "fast" ? env.PAI_LOCAL_FAST_URL : env.PAI_LOCAL_STANDARD_URL
  if (override) return override
  try {
    const cfg = Bun.YAML.parse(readFileSync(configPath, "utf-8")) as any
    const u = new URL(String(cfg?.ollama?.base_url))
    u.port = TIERS[tier].port
    return u.origin
  } catch {
    return `http://127.0.0.1:${TIERS[tier].port}`
  }
}

export interface LocalJsonOptions {
  tier: Tier
  caller: string
  system: string
  user: string
  schema: object
  maxTokens?: number
  temperature?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  baseUrl?: string
  log?: boolean // default true; tests pass false
}

export type LocalJsonResult<T> =
  | { ok: true; value: T; tokensIn: number; tokensOut: number; ms: number }
  | { ok: false; error: string; ms: number }

export async function localJson<T>(o: LocalJsonOptions): Promise<LocalJsonResult<T>> {
  const t0 = Date.now()
  const base = o.baseUrl ?? ubullmBaseUrl(o.tier)
  const model = TIERS[o.tier].model
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 180_000)
  let result: LocalJsonResult<T>
  try {
    const res = await (o.fetchImpl ?? fetch)(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        temperature: o.temperature ?? 0.2,
        max_tokens: o.maxTokens ?? 1500,
        chat_template_kwargs: { enable_thinking: false },
        response_format: { type: "json_schema", json_schema: { name: "out", schema: o.schema } },
        messages: [{ role: "system", content: o.system }, { role: "user", content: o.user }],
      }),
      signal: controller.signal,
    })
    if (!res.ok) result = { ok: false, error: `HTTP ${res.status}`, ms: Date.now() - t0 }
    else {
      const body: any = await res.json()
      const content = body?.choices?.[0]?.message?.content ?? ""
      try {
        result = { ok: true, value: JSON.parse(content) as T, tokensIn: body?.usage?.prompt_tokens ?? 0, tokensOut: body?.usage?.completion_tokens ?? 0, ms: Date.now() - t0 }
      } catch {
        result = { ok: false, error: content ? "unparseable JSON" : "empty content", ms: Date.now() - t0 }
      }
    }
  } catch (e) {
    result = { ok: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 }
  } finally {
    clearTimeout(timer)
  }
  if (o.log !== false) {
    try {
      appendFileSync(join(PAI, "MEMORY", "OBSERVABILITY", "inference-calls.jsonl"), JSON.stringify({
        timestamp: new Date().toISOString(), backend: "local", caller: o.caller, model, success: result.ok,
        latency_ms: result.ms, ...(result.ok ? { tokens_in: result.tokensIn, tokens_out: result.tokensOut } : { error: result.error }),
      }) + "\n")
    } catch { /* logging never breaks the job */ }
  }
  return result
}
