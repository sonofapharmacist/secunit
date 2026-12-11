/**
 * Decide whether a streamed chat completion actually produced a usable answer.
 *
 * Used by AnvilProgress.ts and ForgeOpenRouter.ts. Before 2026-10-04 both reported `verdict: success`
 * whenever the stream sent `[DONE]`, even with zero content. A reasoning model that spent its whole
 * --max-tokens budget thinking (finish_reason=length) therefore looked like a clean, finding-free
 * audit. Empty or truncated output is now an error that names the cause; any partial text still
 * reaches the final file.
 */

export type StreamVerdict = { verdict: "success" } | { verdict: "error"; reason: string }

/** finish_reason from one parsed SSE chunk, if this chunk carries one. */
export function finishReasonOf(parsed: unknown): string | null {
  const choices = (parsed as { choices?: unknown })?.choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const fr = (choices[0] as { finish_reason?: unknown })?.finish_reason
  return typeof fr === "string" && fr.length > 0 ? fr : null
}

export function streamVerdict(o: { sawDone: boolean; accumulated: string; finishReason: string | null }): StreamVerdict {
  const empty = o.accumulated.trim().length === 0
  if (empty && o.finishReason === "length") {
    return { verdict: "error", reason: "no content: the whole output budget went to reasoning (finish_reason=length); raise --max-tokens" }
  }
  if (empty) {
    return { verdict: "error", reason: `no content (finish_reason=${o.finishReason ?? "none"}, ${o.sawDone ? "stream completed" : "stream ended without [DONE]"})` }
  }
  if (o.finishReason === "length") {
    return { verdict: "error", reason: "truncated: output hit --max-tokens (finish_reason=length); partial output is in the final file" }
  }
  return { verdict: "success" }
}
