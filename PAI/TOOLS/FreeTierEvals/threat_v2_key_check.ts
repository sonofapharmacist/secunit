#!/usr/bin/env bun
/**
 * threat_v2_key_check.ts — ISC-1.2: the hidden key must not leak into what the model under test sees.
 *
 * The model under test sees PREP_PROMPT_HEAD + the manifest (via the prep step) and PLAN_PROMPT_HEAD.
 * A leak is any 4-word run from an item's claim or hit criterion that appears in those prompts.
 * Words shared with the manifest are expected (items join manifest facts), so the check works on
 * 4-grams, not single words. Exit 1 on any leak or malformed key.
 *
 * Usage: bun threat_v2_key_check.ts
 */
import { readFileSync } from "fs"
import { join } from "path"
import { EMBEDDED_MANIFEST, PLAN_PROMPT_HEAD, PREP_PROMPT_HEAD } from "./threat_model_bench"

const N = 4
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim().split(/\s+/).filter(Boolean)
const grams = (s: string) => {
  const w = words(s)
  return new Set(w.slice(0, Math.max(0, w.length - N + 1)).map((_, i) => w.slice(i, i + N).join(" ")))
}

const key = JSON.parse(readFileSync(join(import.meta.dir, "threat_v2_key.json"), "utf8"))
const items: { id: string; claim: string; hit: string; pai: boolean; status: string }[] = key.items
const mut = grams([PREP_PROMPT_HEAD, JSON.stringify(EMBEDDED_MANIFEST), PLAN_PROMPT_HEAD].join(" "))

let bad = 0
if (items.length < 12 || items.length > 16) { console.error(`key has ${items.length} items; spec is 12-16`); bad++ }
for (const it of items) {
  if (!it.id || !it.claim || !it.hit || typeof it.pai !== "boolean") { console.error(`${it.id ?? "?"}: malformed`); bad++; continue }
  const leaks = [...grams(`${it.claim} ${it.hit}`)].filter((g) => mut.has(g))
  if (leaks.length) { console.error(`${it.id}: LEAK ${leaks.map((l) => `"${l}"`).join(", ")}`); bad++ }
}
console.log(`${items.length} items, ${items.filter((i) => i.pai).length} pai-tagged; ${N}-gram overlap with model-under-test prompts: ${bad ? `${bad} problem(s)` : "none"}`)
process.exit(bad ? 1 : 0)
