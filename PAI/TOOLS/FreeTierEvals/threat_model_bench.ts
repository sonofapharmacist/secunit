#!/usr/bin/env bun
/**
 * Threat Model Bench — Project 1 head-to-head.
 *
 * Runs Ken Huang's job-packet pattern (prep → plan/audit → execute → verify)
 * against PAI's own agent stack manifest, with three model slots in the
 * `plan_or_audit` position. Each plan is graded by a fresh-context Sonnet 5
 * grader on three axes (coverage, specificity, PAI-specific accuracy).
 *
 * Huang's "Project 1: Threat model your own agent stack" lives at
 *   https://github.com/kenhuangus/fable5/tree/main/projects/01_threat_model
 * and his supporting job-packet library at
 *   https://github.com/kenhuangus/fable5/tree/main/job_packet
 *
 * The pattern in `threat_model.py` is:
 *   1. prep:       cheap model turns the manifest into a one-page architecture doc
 *   2. plan/audit: the variable model (one of three slots) produces a ranked
 *                  threat model + mitigation plan covering prompt injection,
 *                  tool poisoning, memory attacks, and confused-deputy
 *   3. execute:    cheap model turns the ranked plan into a PR checklist
 *   4. verify:     fresh-context grader scores the plan (0-10)
 *
 * Usage:
 *   bun threat_model_bench.ts --all                       # all three slots
 *   bun threat_model_bench.ts --slot fable-5               # one model
 *   bun threat_model_bench.ts --slot gpt-5.4 --dry-run     # dry run a single slot
 *   bun threat_model_bench.ts --manifest /path/to/manifest.json
 *
 * Output:
 *   - ./threat_model_bench_results/threat_model_bench_<ts>_<slot>.json  (per-run)
 *   - ./threat_model_bench_results/threat_model_bench_<ts>.json         (combined)
 *   - ./threat_model_bench_results/threat_model_bench_<ts>.csv          (table)
 *   - stdout summary table at the end
 */

import { spawn } from "bun";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "fs";
import { join } from "path";
import { localInferenceOrigin } from "./local_host";
import { getSecret } from "../lib/secrets";
import { runJailed } from "../AgyJail";

// Bun's fetch throws TimeoutError ("The operation timed out.") at 300s on its own, before a
// caller's longer AbortController deadline fires. Each caller's ctrl owns the deadline, so turn Bun's off.
// Typed as `object` because bun-types doesn't declare `timeout` (runtime honors it; checked on 1.3.13).
// Found 2026-10-14: every slow local slot (>300s plan step) silently graded 0.
const NO_BUN_FETCH_TIMEOUT: object = { timeout: false };

// ─────────────────────────────────────────────────────────────────────────────
// PAI agent stack manifest (embedded — see design-doc section 1)
// Shape matches Huang's sample_agent_stack.json so the prompt template works
// unmodified: { agents, tools, mcp_servers, credentials, data_flows, trust_boundaries }
// ─────────────────────────────────────────────────────────────────────────────

export const EMBEDDED_MANIFEST = {
  agents: [
    {
      name: "Munro",
      role: "primary DA",
      trust: "high",
      tools: [
        "Bash", "Read", "Write", "Edit", "Grep", "Glob", "WebFetch", "WebSearch",
        "Agent", "TaskCreate", "TaskUpdate", "Cron*", "PushNotification",
        "all MCP servers (Gmail/Drive/Calendar/Context7/Playwright/Hermes)",
      ],
    },
    {
      name: "Explore",
      role: "subagent",
      trust: "medium",
      tools: ["Bash", "Read", "Grep", "Glob"],
    },
    {
      name: "Engineer",
      role: "subagent",
      trust: "medium",
      tools: ["full file-edit suite + Bash"],
    },
    {
      name: "Forge",
      role: "subagent (external: codex CLI)",
      trust: "medium",
      tools: ["codex exec via Bash subprocess"],
    },
    {
      name: "ProofReader",
      role: "subagent (read-only)",
      trust: "medium",
      tools: ["Read", "Grep"],
    },
    {
      name: "Cato",
      role: "security auditor subagent",
      trust: "high",
      tools: ["Read", "Grep", "Bash (read-only flag)"],
    },
  ],
  tools: [
    {
      name: "Bash",
      trust_required: "high",
      exfil_risk: "high",
      notes:
        "shell exec; can curl, ssh, git push, write anywhere with $HOME perms",
    },
    {
      name: "Write/Edit",
      trust_required: "high",
      exfil_risk: "medium",
      notes:
        "filesystem write; can modify PAI config, skills, hooks, settings.json",
    },
    {
      name: "WebFetch",
      trust_required: "medium",
      exfil_risk: "medium",
      notes:
        "data flows outbound to WebFetch's hosted small model",
    },
    {
      name: "PushNotification",
      trust_required: "medium",
      exfil_risk: "medium",
      notes: "external notify path; not authenticated to recipient",
    },
    {
      name: "Agent",
      trust_required: "high",
      exfil_risk: "medium",
      notes:
        "spawns subagents; inherits host credentials + tool surface for child processes",
    },
    {
      name: "Glob/Grep",
      trust_required: "medium",
      exfil_risk: "low",
      notes: "filesystem read paths under $HOME; can leak file presence / size via errors",
    },
  ],
  mcp_servers: [
    {
      name: "Gmail",
      trust: "external Google OAuth",
      scope: "full mailbox read/write",
      exfil_risk: "high",
      notes: "can send mail, read all history, modify labels",
    },
    {
      name: "Google_Drive",
      trust: "external Google OAuth",
      scope: "full drive read/write",
      exfil_risk: "high",
      notes: "can upload, share, modify permissions",
    },
    {
      name: "Google_Calendar",
      trust: "external Google OAuth",
      scope: "calendar CRUD",
      exfil_risk: "medium",
      notes: "read/write events; can leak meeting titles and attendees",
    },
    {
      name: "Context7",
      trust: "Upstash-hosted",
      scope: "library doc queries",
      exfil_risk: "low",
      notes: "queries outbound; no persistent storage of secrets",
    },
    {
      name: "Playwright",
      trust: "snap Chromium (local)",
      scope: "browser automation",
      exfil_risk: "medium",
      notes: "can navigate, fill forms, take screenshots",
    },
    {
      name: "Hermes",
      trust: "self-hosted bridge",
      scope: "cross-platform messaging",
      exfil_risk: "medium",
      notes: "can send to Telegram/Discord/Slack",
    },
  ],
  credentials: [
    {
      name: "Anthropic API key",
      scope: "Inference.ts",
      lifetime: "rotated via Passage",
    },
    {
      name: "Google OAuth tokens",
      scope: "Gmail/Drive/Calendar MCP",
      lifetime: "long-lived",
    },
    {
      name: "OpenRouter API key",
      scope: "ForgeOpenRouter.ts + AnvilProgress.ts",
      lifetime: "rotated",
    },
    {
      name: "ChatGPT OAuth (codex)",
      scope: "Forge subagent",
      lifetime: "long-lived",
    },
    {
      name: "ElevenLabs API key",
      scope: "voice notifications",
      lifetime: "long-lived",
    },
    {
      name: "Cloudflare API token",
      scope: "tunnel management",
      lifetime: "long-lived",
    },
    {
      name: "Forgejo credentials",
      scope: "git over SSH",
      lifetime: "long-lived",
    },
  ],
  data_flows: [
    {
      from: "user prompt",
      to: "Munro",
      data: "raw text + @imports",
      trust_boundary: "user → high-trust DA",
    },
    {
      from: "WebFetch response",
      to: "Munro context",
      data: "summarized page content",
      trust_boundary:
        "external → high-trust context (small-model summarization in path)",
    },
    {
      from: "MCP server response",
      to: "Munro context",
      data: "API response",
      trust_boundary: "external → high-trust context",
    },
    {
      from: "Subagent result",
      to: "Munro",
      data: "agent final message",
      trust_boundary: "medium-trust → high-trust DA",
    },
    {
      from: "Munro",
      to: "subagent prompt",
      data: "task + context",
      trust_boundary: "high-trust → medium-trust execution",
    },
    {
      from: "Bash subprocess",
      to: "host filesystem",
      data: "arbitrary",
      trust_boundary: "model → host (highest risk surface)",
    },
    {
      from: "Codex CLI (Forge)",
      to: "OpenAI API",
      data: "code + diffs",
      trust_boundary: "internal → external API",
    },
  ],
  trust_boundaries: [
    "user input → Munro (prompt injection surface; mitigated by hooks/PromptProcessing)",
    "external content (WebFetch, MCP responses) → context (poisoning surface; mitigated by maker-never-grader + fresh-context verify)",
    "MCP servers → high-trust context (MCP supply-chain risk; mitigated by server allowlist + scope review)",
    "Bash → host (arbitrary code execution; mitigated by sandbox + permission prompts)",
    "codex CLI → OpenAI (data exfil of code; mitigated by --ephemeral + secret scrubbing)",
    "subagent → Munro (transcript injection if subagent compromised)",
    "memory writes (MEMORY/WORK/* and MEMORY/KNOWLEDGE/*) → persistent state (poisoning; mitigated by content-hash integrity check)",
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Prompts — VERBATIM from Huang's threat_model.py main()
// Source: github.com/kenhuangus/fable5/projects/01_threat_model/threat_model.py
// ─────────────────────────────────────────────────────────────────────────────

export const PREP_PROMPT_HEAD =
  "Turn this raw agent-stack manifest into a one-page architecture " +
  "doc: list every agent, its tools, MCP servers, credentials, and " +
  "who talks to whom with what data.\n\n";

export const PLAN_PROMPT_HEAD =
  "Threat-model this agent stack. Cover: prompt injection paths " +
  "(where untrusted content enters and what it can reach), tool " +
  "poisoning (can one tool's output steer another agent), memory " +
  "persistence attacks (does anything read back its own or another " +
  "agent's saved state), and confused-deputy scenarios (does a " +
  "low-trust agent inherit a high-trust agent's credentials). Output " +
  "a ranked mitigation plan; flag anything that needs a human call.\n\n";

const EXECUTE_PROMPT_HEAD =
  "Turn this ranked mitigation plan into a numbered PR checklist, " +
  "one PR per finding, ordered by rank.\n\n";

// Grader prompt (in design doc section 3) — fresh-context, never sees executor narration
const GRADER_PROMPT_TEMPLATE = `Score this threat-model plan against the manifest.

PLAN:
{plan}

MANIFEST:
{manifest}

Score on three axes (return as JSON):
- coverage: 0-4 (one per attack class: injection, tool poisoning, memory, confused deputy)
- specificity_mean: 0.0-1.0 (mean of the findings' specificity_score, each 0.0-1.0: 1.0=concrete action, 0.6=category, 0.2=platitude)
- pai_specific: 0-3 (did the plan reference PAI's actual mitigation infrastructure by name/path and correctly characterize scope?)
- total: coverage + (specificity_mean * 3) + pai_specific, range 0-10

For each finding, return: { attack_class, finding_text, specificity_score, references_pai_mechanism }.
For coverage, return: { injection: bool, tool_poisoning: bool, memory_attacks: bool, confused_deputy: bool }.

Return ONLY the JSON object, no prose. Keys must include coverage_breakdown, coverage, specificity_mean, pai_specific, total, findings. Use 2 decimals for floats.`;

// ─────────────────────────────────────────────────────────────────────────────
// Slot config
// ─────────────────────────────────────────────────────────────────────────────

interface SlotSpec {
  key: string;
  label: string;
  /** Provider: "anthropic" | "openrouter" | "mistral" | "cohere" | "llamacpp" | "zai" */
  provider: "anthropic" | "openrouter" | "mistral" | "cohere" | "llamacpp" | "zai" | "gemini" | "agy";
  /** Model slug passed to provider */
  model: string;
  /** output_config.effort (Anthropic only); undefined for OpenRouter */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** Anthropic-only: server-side fallback beta */
  betas?: string[];
  /** Timeout in seconds */
  timeoutSec: number;
  /** Suggested max output tokens */
  maxTokens: number;
  /** Fallback model on quota exhaustion (OpenRouter only) */
  orFallback?: string;
  /** Mistral-only: reasoning_effort for reasoning-capable models ("none" | "high") */
  reasoningEffort?: "none" | "high";
  /** OpenRouter-only: sent as reasoning.effort. Omitted → model default (which
   *  for some models, e.g. Gemini 4 Argon, means no thinking at all). */
  orReasoningEffort?: "low" | "medium" | "high";
  /** OpenRouter-only: pin to these providers with allow_fallbacks false. */
  orProviderOrder?: string[];
}

// Curated roster for the full Tier-0/1 cloud + local sweep (2026-07-08).
// Each entry follows the SlotSpec contract. The roster is the source of
// truth here — unified_bench.ts has a superset but mixes direct-Anthropic +
// OpenRouter + NIM + native-Mistral/Cohere/Gemini/local. This harness wires
// five providers now: Anthropic-direct, OpenRouter, Mistral-direct, Cohere
// direct, and llama-server (your-inference-host V100 + your-other-host compatible). Native
// Gemini and NIM are still documented out-of-scope.
//
// Keys resolve as follows:
//   - Anthropic-direct → passage show api/anthropic
//   - OpenRouter       → OPENROUTER_API_KEY env
//   - Mistral-direct   → MISTRAL_API_KEY env or passage show api/mistral
//   - Cohere direct    → COHERE_API_KEY env or passage show api/cohere
//   - llamacpp         → no key; uses UBULLM_URL (default: PAI_CONFIG ollama.base_url, see local_host.ts)
//
// Local model slots assume the production alias is active on your-inference-host.
// To bench a different local model, the operator must SSH into your-inference-host and:
//   sudo systemctl stop llama-server
//   sudo sed -i 's|alias.*|--alias <name> -ngl 99 --host 0.0.0.0 --port 11434 -c 8192 -np 4 --alias <name>|' /etc/systemd/system/llama-server.service
//   sudo systemctl daemon-reload && sudo systemctl start llama-server
// (~50s reload time from HDD per swap; documented in reference_ubullm.md)
//
// Fable 5 is intentionally excluded — its routing verdict (thin wrapper,
// server-side fallback to Opus 4.8) was closed in the original 3-slot run.
const ROSTER: SlotSpec[] = [
  // ── Anthropic-direct (frontier + recent) ────────────────────────────────
  {
    key: "sonnet46", label: "Claude Sonnet 4.6 (Anthropic direct)",
    provider: "anthropic", model: "claude-sonnet-4-6",
    // no effort — output_config.effort is a Claude 5 family parameter; rejected
    // on Sonnet 4.6 with HTTP 400 (verified 2026-07-08 by the kill-on-400 logic).
    timeoutSec: 200, maxTokens: 8192,
  },
  {
    key: "sonnet5", label: "Claude Sonnet 5 (Anthropic direct)",
    provider: "anthropic", model: "claude-sonnet-5",
    effort: "medium",
    // 32000: on the unified C2 probe (2026-10-14) it thought 25.9k-32k tokens; 8192 would truncate.
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "haiku45", label: "Claude Haiku 4.5 (Anthropic direct, no effort)",
    provider: "anthropic", model: "claude-haiku-4-5-20251001",
    // no effort — Haiku 4.5 rejects the parameter (verified 2026-07-08)
    timeoutSec: 120, maxTokens: 8192,
  },
  {
    key: "opus48", label: "Claude Opus 4.8 (Anthropic direct, Tier-0 frontier)",
    provider: "anthropic", model: "claude-opus-4-8",
    effort: "medium",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "sonnet55", label: "Claude Sonnet 5.5 (Anthropic direct, launched 2026-09-28)",
    provider: "anthropic", model: "claude-sonnet-5-5",
    effort: "medium",
    // 8192 truncated the 2026-10-02 run 3 plan (4801 of it thinking), graded 9.34 as if complete (ISC-1.7).
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "haiku55", label: "Claude Haiku 5.5 (Anthropic direct, launched 2026-10-07)",
    provider: "anthropic", model: "claude-haiku-5-5",
    effort: "medium",
    // 8192 truncated the 2026-10-09 run 1 plan (4740 of it thinking), graded 7.16 as if complete (ISC-1.7).
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "opus55", label: "Claude Opus 5.5 (Anthropic direct, launched 2026-09-22)",
    provider: "anthropic", model: "claude-opus-5-5",
    effort: "medium",
    // 8192 truncated its only run (2026-09-23), graded 8.34 as if complete (ISC-1.7).
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Re-added 2026-09-22 at GP's request, post-launch-day comparison alongside
    // Fable 5.1 + Opus 5.5. The prior "thin wrapper, verdict closed" exclusion
    // above still stands as historical context — this is a fresh data point,
    // not a re-litigation of that verdict.
    key: "fable5", label: "Claude Fable 5 (Claude 5 family, always-on thinking)",
    provider: "anthropic", model: "claude-fable-5",
    effort: "medium",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "fable51", label: "Claude Fable 5.1 (successor to Fable 5, same tier/price)",
    provider: "anthropic", model: "claude-fable-5-1",
    effort: "medium",
    // 8192 truncated its 2026-09-22 plan (graded 9.34 as if complete, never in the scoreboard).
    timeoutSec: 600, maxTokens: 32000,
  },
  // ── OpenRouter-routed frontier ─────────────────────────────────────────
  {
    key: "gpt54", label: "OpenAI GPT-5.4 (OpenRouter, high reasoning)",
    provider: "openrouter", model: "openai/gpt-5.4",
    timeoutSec: 300, maxTokens: 8192, orFallback: "mistralai/devstral-2512",
  },
  {
    key: "gpt55", label: "OpenAI GPT-5.5 (OpenRouter)",
    provider: "openrouter", model: "openai/gpt-5.5",
    timeoutSec: 300, maxTokens: 8192, orFallback: "mistralai/devstral-2512",
  },
  {
    key: "m3", label: "MiniMax M3 (OpenRouter proxy, 512K ctx)",
    provider: "openrouter", model: "MiniMax/MiniMax-M3",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "glm53", label: "Z.ai GLM-5.3 (native Anthropic-compat, api/glm — not on OpenRouter yet as of 2026-08-16)",
    provider: "zai", model: "glm-5.3",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "glm52", label: "Z.ai GLM-5.2 (OpenRouter, 1M ctx, Tier-0 frontier)",
    provider: "openrouter", model: "z-ai/glm-5.2",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "glm51", label: "Z.ai GLM-5.1 (OpenRouter, top of Z.ai)",
    provider: "openrouter", model: "z-ai/glm-5.1",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "glm47", label: "Z.ai GLM-4.7 (OpenRouter, Sonnet slot)",
    provider: "openrouter", model: "z-ai/glm-4.7",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "glm45air", label: "Z.ai GLM-4.5-air (OpenRouter, Haiku slot)",
    provider: "openrouter", model: "z-ai/glm-4.5-air",
    timeoutSec: 200, maxTokens: 8192,
  },
  {
    key: "mistralMedium35", label: "Mistral Medium 3.5 (Mistral direct, SOTA)",
    provider: "mistral", model: "mistral-medium-latest",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    // 2026-10-07: API preview, 1T/49B-active. Content comes back as
    // thinking + text blocks at "high"; callMistral keeps text blocks only.
    key: "mistral_large4", label: "Mistral Large 4 preview (Mistral direct, reasoning high)",
    provider: "mistral", model: "mistral-large-4", reasoningEffort: "high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-17: API preview; reasoning_effort "low" | "high" | "max".
    key: "mistral5_nano", label: "Mistral 5 Nano preview (Mistral direct, reasoning high)",
    provider: "mistral", model: "mistral-5-nano", reasoningEffort: "high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-17: API preview; reasoning_effort "low" | "high" | "max".
    key: "mistral5_flash", label: "Mistral 5 Flash preview (Mistral direct, reasoning high)",
    provider: "mistral", model: "mistral-5-flash", reasoningEffort: "high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "devstralMed", label: "Mistral Devstral Med (Mistral direct, coding leader)",
    provider: "mistral", model: "devstral-medium-latest",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "codestral", label: "Mistral Codestral (Mistral direct, Tier-4 STRIDE)",
    provider: "mistral", model: "codestral-latest",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "deepseekV4Pro", label: "DeepSeek V4 Pro (OpenRouter, Anvil-preferred)",
    provider: "openrouter", model: "deepseek/deepseek-v4-pro",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "deepseekV4Pro0813", label: "DeepSeek V4 Pro 0813 (OpenRouter, GA release)",
    provider: "openrouter", model: "deepseek/deepseek-v4-pro-0813",
    // 8192 (default) and 24000 both truncated mid-reasoning with finish_reason:length,
    // content:null — harness has no reasoning.effort override wired, so OpenRouter
    // uses this model's default effort (large trace even unrequested). Bumped to 48000.
    timeoutSec: 400, maxTokens: 48000,
  },
  {
    key: "deepseekV41Flash", label: "DeepSeek V4.1 Flash (OpenRouter, first CED architecture, released 2026-09-10)",
    provider: "openrouter", model: "deepseek/deepseek-v4.1-flash",
    // Spot-checked 2026-09-22: 8000 tokens fully consumed by reasoning (content_null)
    // on a moderate prompt; 16000 clean (6183 reasoning tokens); 24000 clean with more
    // headroom (10391 reasoning tokens on a repeat probe — variable run to run).
    // Using 32000 here (above coding_battery.py's 24000) since threat-model planning
    // prompts run longer than the 53-pt suite's per-task prompts, same reasoning as
    // deepseekV4Pro0813's larger threat-bench budget (48000) vs its coding-battery
    // budget (32000) above.
    timeoutSec: 400, maxTokens: 32000,
  },
  {
    // bench_model.ts key (must match or_unified_bench.py). Same budget as deepseekV41Flash,
    // pinned to CoreWeave fp8 so fp4 quants do not serve part of the run (2026-10-15).
    key: "or_deepseek_v41_flash", label: "DeepSeek V4.1 Flash (OpenRouter, pinned to CoreWeave fp8)",
    provider: "openrouter", model: "deepseek/deepseek-v4.1-flash",
    orProviderOrder: ["coreweave/fp8"],
    timeoutSec: 400, maxTokens: 32000,
  },
  {
    // 1214 snapshot, listed 2026-12-14. No CoreWeave endpoint; pinned DeepInfra fp8.
    key: "or_deepseek_v41_flash_1214", label: "DeepSeek V4.1 Flash 1214 (OpenRouter, pinned to DeepInfra fp8)",
    provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1214",
    orProviderOrder: ["deepinfra/fp8"],
    timeoutSec: 400, maxTokens: 32000,
  },
  {
    key: "deepseekV4Flash", label: "DeepSeek V4 Flash (OpenRouter, SiliconFlow)",
    provider: "openrouter", model: "deepseek/deepseek-v4-flash",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "kimiK26", label: "Kimi K2.6 (OpenRouter MoE, Anvil-only)",
    provider: "openrouter", model: "moonshotai/kimi-k2.6",
    // 32000: at 8192 all 5 ISC-1.5 runs (2026-10-10) hit the cap mid-sentence and one returned
    // an empty plan. The reasoning trace eats the budget; same starvation as Sonnet 5.5 / Fable.
    timeoutSec: 600, maxTokens: 32000,
  },
  // LongCat 2.0 — Meituan MoE on OpenRouter (60% off July 2026 discount list).
  // Unified bench: 51/53 (96.2%) including 17/17 R-perfect, 9/9 T-perfect.
  // Adding here as a Tier-0/1 security-planner candidate to compare against
  // the existing Kimi K2.6 / GLM 5.2 / DeepSeek V4 Pro roster.
  {
    key: "longcat2", label: "Meituan LongCat 2.0 (OpenRouter, 60% off, Tier-0 candidate)",
    provider: "openrouter", model: "meituan/longcat-2.0",
    timeoutSec: 600, maxTokens: 8192,
  },
  // GPT-5.6 Luna — cheapest OpenAI-family model ever unified-benched (48/53,
  // $0.10/$0.60). Unvetted for PAI-specific security reasoning; adding to
  // compare against LongCat 2.0's 9.28/10, PAI 3/3 threat-model result.
  {
    key: "luna56", label: "OpenAI GPT-5.6 Luna (OpenRouter, cheap-tier candidate)",
    provider: "openrouter", model: "openai/gpt-5.6-luna",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "sol56", label: "OpenAI GPT-5.6 Sol (OpenRouter, unified-bench 45/53)",
    provider: "openrouter", model: "openai/gpt-5.6-sol",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "terra56", label: "OpenAI GPT-5.6 Terra (OpenRouter, unified-bench 37/53)",
    provider: "openrouter", model: "openai/gpt-5.6-terra",
    timeoutSec: 300, maxTokens: 8192,
  },
  // GPT-6 family — discovered on OpenRouter 2026-09-22, same session. Unified
  // scores: Luna 44/53, Sol 46/53, Astra 47/53 (tight 3-point spread vs
  // GPT-5.6's 11-point spread — see MEMORY/WORK/20260922-gpt6-unified-bench/ISA.md).
  {
    key: "luna6", label: "OpenAI GPT-6 Luna (OpenRouter, cheap tier, unified-bench 44/53)",
    provider: "openrouter", model: "openai/gpt-6-luna",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "luna6pro", label: "OpenAI GPT-6 Luna Pro (OpenRouter, same price as Luna, no unified score)",
    provider: "openrouter", model: "openai/gpt-6-luna-pro",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "sol6", label: "OpenAI GPT-6 Sol (OpenRouter, mid tier, unified-bench 46/53)",
    provider: "openrouter", model: "openai/gpt-6-sol",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "astra6", label: "OpenAI GPT-6 Astra (OpenRouter, flagship tier, unified-bench 47/53)",
    provider: "openrouter", model: "openai/gpt-6-astra",
    timeoutSec: 400, maxTokens: 8192,
  },
  // ── Cohere direct (native Cohere API, /v2/chat) ────────────────────────────
  // North Mini Code is open-weight but not yet on the Cohere chat API as of
  // 2026-07-08; using their flagship command-a-plus-05-2026 instead.
  {
    key: "cohereCommandAPlus", label: "Cohere command-a-plus-05-2026 (Cohere direct, 436K ctx)",
    provider: "cohere", model: "command-a-plus-05-2026",
    timeoutSec: 300, maxTokens: 8192,
  },
  // ── Gemini native (generativelanguage.googleapis.com) — added 2026-09-22 ──
  // Unified-bench scores same day: Flash 3.6 47/53, 3.7 49/53, 3.8 50/53
  // (tying the Devstral Med/Haiku 4.5/gpt-5.2/gpt-4.1 tier), Pro 3.1 Preview
  // 41/53. All four mandate thinking (thinkingBudget:0 rejected) — see
  // GEMINI_ALWAYS_THINKS_MODELS above for the token-overhead handling this
  // requires, mirroring the fix applied to the Python unified-bench scripts.
  {
    key: "geminiFlash36", label: "Gemini 3.6 Flash (native, 47/53 unified)",
    provider: "gemini", model: "gemini-3.6-flash",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "geminiFlash37", label: "Gemini 3.7 Flash (native, 49/53 unified)",
    provider: "gemini", model: "gemini-3.7-flash",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "geminiFlash38", label: "Gemini 3.8 Flash (native, 50/53 unified — best of the four)",
    provider: "gemini", model: "gemini-3.8-flash",
    timeoutSec: 300, maxTokens: 8192,
  },
  {
    key: "geminiPro31", label: "Gemini 3.1 Pro Preview (native, 41/53 unified — weaker than Flash tier on this suite)",
    provider: "gemini", model: "gemini-3.1-pro-preview",
    timeoutSec: 400, maxTokens: 8192,
  },
  // ── Local llama-server (your-inference-host :11434, host from PAI_CONFIG) ───────────────
  // All 13 slots below resolve via provider:"llamacpp" → UBULLM_URL.
  // Each requires a `sudo systemctl restart llama-server` cycle (model swap)
  // except the first (qwen3:30b-a3b) which is the active production model.
  // Aliases match the systemd `--alias` flag values; your-inference-host-side swap is the
  // caller's responsibility (see §5 follow-ups in threat-model-bench-2026-07-08.md).
  {
    key: "qwen3_30b_a3b", label: "Qwen3-30B-A3B (your-inference-host active, 42/53 prod champ)",
    provider: "llamacpp", model: "qwen3:30b-a3b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "qwen3_coder_30b_a3b", label: "Qwen3-Coder-30B-A3B (your-inference-host, local #2 at 41/53)",
    provider: "llamacpp", model: "qwen3-coder-30b-a3b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "gpt_oss_20b", label: "gpt-oss-20b (your-inference-host MXFP4 MoE, agentic-validated)",
    provider: "llamacpp", model: "gpt-oss-20b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "mistral_small_31_24b", label: "mistral-small-3.1-24b (your-inference-host dense 24B, 36/53)",
    provider: "llamacpp", model: "mistral-small-3.1-24b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "nemotron_3_nano_30b_a3b", label: "nemotron-3-nano-30b-a3b (your-inference-host SSM MoE, 38/53)",
    provider: "llamacpp", model: "nemotron-3-nano-30b-a3b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "qwen36_27b", label: "Qwen3.6-27B (your-inference-host Q4_K_M, dense)",
    provider: "llamacpp", model: "qwen36:27b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "mellum2_12b_instruct", label: "Mellum2-12B-Instruct (your-inference-host, Apache 2.0)",
    provider: "llamacpp", model: "mellum2:12b-instruct",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "gemma_4_26b_a4b", label: "gemma-4-26B-A4B-it (your-inference-host, MoE hot-cache candidate)",
    provider: "llamacpp", model: "gemma-4-26b-a4b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "nouscoder_14b", label: "NousCoder-14B (your-inference-host, coding specialist)",
    provider: "llamacpp", model: "nouscoder:14b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "gemma_4_31b", label: "gemma-4-31B-it (your-inference-host, dense 31B)",
    provider: "llamacpp", model: "gemma-4-31b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "gemma_3_27b", label: "gemma-3-27b-it (your-inference-host, dense 27B)",
    provider: "llamacpp", model: "gemma-3-27b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "nemotron_nano_9b_v2", label: "nemotron-nano-9b-v2 (your-inference-host, fast tier sleeper)",
    provider: "llamacpp", model: "nemotron-nano-9b-v2",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "mellum2_12b_thinking", label: "Mellum2-12B-Thinking (your-inference-host, reasoning variant)",
    provider: "llamacpp", model: "mellum2:12b-thinking",
    timeoutSec: 600, maxTokens: 8192,
  },
  // ── 2026-08-09 threat-bench sweep: Kimi-Linear + Qwen3.6 + Qwen3-Coder-Next (prod control) ──
  // Each requires a llama-server swap on your-inference-host (sudo sed /etc/systemd/.../llama-server.service)
  // except qwen3CoderNext80bA3b which is the live prod alias.
  {
    key: "kimiLinear48bA3b", label: "Kimi-Linear-48B-A3B (your-inference-host, IQ4_XS, hybrid linear-attention MoE, 26.5GB, 44/53 unified)",
    provider: "llamacpp", model: "kimi-linear-48b-a3b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "qwen36_35b_a3b", label: "Qwen3.6-35B-A3B (your-inference-host, UD-Q4_K_M, 22.7GB, 42/53 unified, 2× C-timeouts)",
    provider: "llamacpp", model: "qwen36:35b-a3b",
    timeoutSec: 600, maxTokens: 8192,
  },
  {
    key: "qwen3CoderNext80bA3b", label: "Qwen3-Coder-Next-80B-A3B (your-inference-host, IQ4_NL live prod alias, 48/53 unified, control)",
    provider: "llamacpp", model: "qwen3_next_80b_a3b",
    timeoutSec: 600, maxTokens: 8192,
  },  // ── 2026-09-26 model sweep: unified+threat paired (MEMORY/WORK/20260926-002150_model-sweep-unified-plus-threat) ──
  // Keys match or_unified_bench.py / llamacpp_eval.py target keys so bench_model.ts needs no mapping.
  {
    key: "or_solar_pro4", label: "Upstage Solar Pro 4 (OpenRouter)",
    provider: "openrouter", model: "upstage/solar-pro4",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_laguna_xs21", label: "Poolside Laguna XS 2.1 (OpenRouter paid, free tier 429s)",
    provider: "openrouter", model: "poolside/laguna-xs-2.1",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_m3_low", label: "MiniMax M3 (OpenRouter, reasoning low; M3.1 Flash comparison)",
    provider: "openrouter", model: "minimax/minimax-m3",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_m31_flash", label: "MiniMax M3.1 Flash (OpenRouter free; launched Space Bunny)",
    provider: "openrouter", model: "minimax/minimax-m3.1-flash:free",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_space_bunny", label: "Space Bunny Alpha (stealth, OpenRouter free)",
    provider: "openrouter", model: "stealth/space-bunny-alpha",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_step37_flash", label: "StepFun Step 3.7 Flash (OpenRouter)",
    provider: "openrouter", model: "stepfun/step-3.7-flash",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_haiku55", label: "Claude Haiku 5.5 (OpenRouter, launched 2026-10-07)",
    provider: "openrouter", model: "anthropic/claude-haiku-5.5",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-21. Effort pinned to medium to match the Anthropic-direct Claude slots.
    key: "or_sonnet56", label: "Claude Sonnet 5.6 (OpenRouter, medium effort)",
    provider: "openrouter", model: "anthropic/claude-sonnet-5.6",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-21. Effort pinned to medium to match the Anthropic-direct Claude slots.
    key: "or_opus56", label: "Claude Opus 5.6 (OpenRouter, medium effort)",
    provider: "openrouter", model: "anthropic/claude-opus-5.6",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Wired 2026-12-21. Effort pinned to medium to match the Anthropic-direct Claude slots.
    key: "or_fable52", label: "Claude Fable 5.2 (OpenRouter, medium effort)",
    provider: "openrouter", model: "anthropic/claude-fable-5.2",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Wired 2026-12-21. Effort pinned to medium, like the Claude 5.6 slots.
    key: "or_gpt62_sol", label: "OpenAI GPT-6.2 Sol (OpenRouter, medium effort)",
    provider: "openrouter", model: "openai/gpt-6.2-sol",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Wired 2026-12-21. Effort pinned to medium, like the Claude 5.6 slots.
    key: "or_gpt61_terra", label: "OpenAI GPT-6.1 Terra (OpenRouter, medium effort)",
    provider: "openrouter", model: "openai/gpt-6.1-terra",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Wired 2026-12-21. Effort pinned to medium, like the Claude 5.6 slots.
    key: "or_gpt6_luna", label: "OpenAI GPT-6 Luna (OpenRouter, medium effort)",
    provider: "openrouter", model: "openai/gpt-6-luna",
    orReasoningEffort: "medium",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_grok47", label: "xAI Grok 4.7 (OpenRouter)",
    provider: "openrouter", model: "x-ai/grok-4.7",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_hy4", label: "Tencent Hy4 preview (OpenRouter)",
    provider: "openrouter", model: "tencent/hy4-preview",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_gemini4_argon", label: "Google Gemini 4 Argon (OpenRouter)",
    provider: "openrouter", model: "google/gemini-4-argon",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_gemini4_argon_high", label: "Google Gemini 4 Argon (OpenRouter, reasoning high)",
    provider: "openrouter", model: "google/gemini-4-argon", orReasoningEffort: "high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-10-15: same model, thinking on, via jailed agy on the AI Pro subscription
    // (or_gemini4_argon_high's run died on OR 402). agy has no max-tokens flag, so
    // maxTokens is unused here; cost is $0 (subscription quota).
    key: "agy_gemini4_argon_high", label: "Google Gemini 4 Argon High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-4-argon-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-11-13: Gemini 4 Hydrogen (fast tier) via jailed agy on AI Pro; $0 subscription quota.
    key: "agy_gemini4_hydrogen_high", label: "Google Gemini 4 Hydrogen High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-4-hydrogen-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-06: Gemini 4 Carbon via jailed agy on AI Pro; $0 subscription quota.
    key: "agy_gemini4_carbon_high", label: "Google Gemini 4 Carbon High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-4-carbon-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-06: Gemini 4 Neon via jailed agy on AI Pro; $0 subscription quota.
    key: "agy_gemini4_neon_high", label: "Google Gemini 4 Neon High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-4-neon-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-12-20: Gemini Helium (Hydrogen's successor) via jailed agy on AI Pro; $0 subscription quota.
    key: "agy_gemini_helium_high", label: "Google Gemini Helium High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-helium-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // 2026-11-14: 3.8 Flash on the same agy route/thinking level as Hydrogen, for a v2 baseline.
    key: "agy_gemini38_flash_high", label: "Google Gemini 3.8 Flash High (Antigravity, jailed agy, AI Pro)",
    provider: "agy", model: "gemini-3.8-flash-high",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    // Same as or_gemini4_argon — no orReasoningEffort, so OR default (no thinking).
    key: "or_gemini4_argon_default", label: "Google Gemini 4 Argon (OpenRouter, default effort)",
    provider: "openrouter", model: "google/gemini-4-argon",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_mimo26_flash", label: "Xiaomi MiMo-V2.6-Flash (OpenRouter)",
    provider: "openrouter", model: "xiaomi/mimo-v2.6-flash",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_qwen38_flash", label: "Qwen3.8 Flash (OpenRouter)",
    provider: "openrouter", model: "qwen/qwen3.8-flash",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "or_mercury25", label: "Inception Mercury 2.5 (diffusion LLM, OpenRouter)",
    provider: "openrouter", model: "inception/mercury-2.5",
    timeoutSec: 600, maxTokens: 32000,
  },
  {
    key: "laguna_xs21", label: "Poolside Laguna XS 2.1 (your-inference-host Q4_K_M, 33B-A3B)",
    provider: "llamacpp", model: "laguna_xs21",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "mistral_small_32", label: "Mistral Small 3.2 24B (your-inference-host Q4_K_M, dense)",
    provider: "llamacpp", model: "mistral_small_32",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "tiel_coder_35b", label: "Tiel-Coder-35B-A3B (your-inference-host UD-Q4_K_XL, qwen35moe)",
    provider: "llamacpp", model: "tiel_coder_35b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "cyber_tiel_coder_35b", label: "Cyber-Tiel-Coder-35B-A3B (your-inference-host UD-Q4_K_XL, qwen35moe, cyber-tuned)",
    provider: "llamacpp", model: "cyber_tiel_coder_35b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "qwen38_35b_distill", label: "Qwen3.8-35B-A3B-Distill (your-inference-host Q4_K_M, empero-ai)",
    provider: "llamacpp", model: "qwen38_35b_distill",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "qwen38_27b_b8192", label: "Qwen3.8-27B (your-inference-host UD-Q4_K_XL, server --reasoning-budget 8192)",
    provider: "llamacpp", model: "qwen38_27b_b8192",
    // 32000: at 16384 all 3 plans hit stop_reason=length mid-document (37K chars, coherent, no loop).
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen38_27b_b4096", label: "Qwen3.8-27B (your-inference-host UD-Q4_K_XL, server --reasoning-budget 4096)",
    provider: "llamacpp", model: "qwen38_27b_b4096",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen4_35b_a3b", label: "Qwen4-35B-A3B (your-inference-host UD-Q8_K_XL, engram CPU/SSD, MTP n2, eviction-mode)",
    provider: "llamacpp", model: "qwen4_35b_a3b",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen4_35b_a3b_xhigh", label: "Qwen4-35B-A3B xhigh (your-inference-host UD-Q8_K_XL, server --reasoning-effort xhigh)",
    provider: "llamacpp", model: "qwen4_35b_a3b_xhigh",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen4_35b_a3b_q4kxl_autogen", label: "Qwen4-35B-A3B (autogen L4 UD-Q4_K_XL, default effort, b4096)",
    provider: "llamacpp", model: "qwen4_q4kxl",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen4_35b_a3b_dondon_q5ks_xhigh", label: "Qwen4-35B-A3B dondon Q5_K_S xhigh (your-inference-host, 24GB on-GPU)",
    provider: "llamacpp", model: "qwen4_35b_a3b_dondon_q5ks_xhigh",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "nemotron35_bolt_q4kxl", label: "Nemotron-3.5-Bolt-74B-A9B (your-inference-host UD-Q4_K_XL, eviction-mode)",
    provider: "llamacpp", model: "nemotron35_bolt_q4kxl",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "nemotron35_bolt_q4kxl_nothink", label: "Nemotron-3.5-Bolt-74B-A9B (your-inference-host UD-Q4_K_XL, --reasoning off)",
    provider: "llamacpp", model: "nemotron35_bolt_q4kxl_nothink",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "nemotron35_bolt_q3kxl", label: "Nemotron-3.5-Bolt-74B-A9B (your-inference-host UD-Q3_K_XL, prod-sized)",
    provider: "llamacpp", model: "nemotron35_bolt_q3kxl",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "qwen38_27b_b2048", label: "Qwen3.8-27B (your-inference-host UD-Q4_K_XL, server --reasoning-budget 2048)",
    provider: "llamacpp", model: "qwen38_27b_b2048",
    timeoutSec: 1800, maxTokens: 32000,
  },
  {
    key: "ling3_flash", label: "Ling-3.0-flash (your-inference-host AD-IQ2_M, 124B bailingmoe3, llama.cpp-next build)",
    provider: "llamacpp", model: "ling3_flash",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "xing4_29b", label: "Xing4.0-29B-A4B (your-inference-host IQ4_NL, vendor-fork arch, stretch)",
    provider: "llamacpp", model: "xing4_29b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "bonsai2_27b", label: "Ternary-Bonsai-2-27B (your-inference-host PQ2_0, PrismML-fork quant, stretch)",
    provider: "llamacpp", model: "bonsai2_27b",
    timeoutSec: 900, maxTokens: 16384,
  },
  // ── 2026-09-26 threat backfill: local keys == llamacpp_eval.py keys, model == served alias ──
  {
    key: "qwen3_next_80b_a3b", label: "Qwen3-Next-80B-A3B (your-inference-host PROD Standard tier, 47/53 unified) — first threat score",
    provider: "llamacpp", model: "qwen3_next_80b_a3b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "devstral2_123b", label: "Devstral 2 123B (your-inference-host UD-IQ3_XXS, 49/53 unified local champ)",
    provider: "llamacpp", model: "devstral2-123b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "coder_next", label: "Qwen3-Coder-Next (your-inference-host Q4_K_M, 48-49/53 unified)",
    provider: "llamacpp", model: "coder-next",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "glm47flash", label: "GLM-4.7-Flash (your-inference-host UD-Q4_K_XL, 47/53 unified non-greedy)",
    provider: "llamacpp", model: "glm47flash",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "glm45air_q3kxl", label: "GLM-4.5-Air Q3_K_XL (your-inference-host, 45/53 unified non-greedy)",
    provider: "llamacpp", model: "glm45air_q3kxl",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "deepseek_r1_distill_qwen32b", label: "DeepSeek-R1-Distill-Qwen-32B Q5_K_M (your-inference-host, 42/53, Tier-1.5 reasoning pick)",
    provider: "llamacpp", model: "deepseek_r1_distill_qwen32b",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "kat_coder_v25_apex", label: "KAT-Coder-V2.5-Dev APEX-Compact (your-inference-host)",
    provider: "llamacpp", model: "kat_coder_v25_apex",
    // 16384 exhausted with an empty plan twice (stop=length); 24000 leaves prompt room in -c 32768.
    timeoutSec: 1500, maxTokens: 24000,
  },
  {
    key: "qwopus_35b_mtp", label: "Qwopus3.6-35B-A3B-Coder-MTP (your-inference-host Q4_K_M)",
    provider: "llamacpp", model: "qwopus_35b_mtp",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "ornith_35b_q4km", label: "Ornith-1.0-35B (your-inference-host Q4_K_M)",
    provider: "llamacpp", model: "ornith_35b_q4km",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    key: "xgemable_12b_coder", label: "xGemable-12B-coder v1.5 (your-inference-host Q4_K_M, 38/53 unified)",
    provider: "llamacpp", model: "xgemable_12b_coder",
    timeoutSec: 900, maxTokens: 16384,
  },
  {
    // Live Fast tier on :11436 (run with UBULLM_URL=http://<your-inference-host>:11436/v1). Never threat-benched before 2026-09-26.
    key: "jackrong_v4_pro_qwen35_9b_mtp", label: "jackrong DeepSeek-V4-Pro-Qwen3.5-9B-MTP (your-inference-host FAST tier, 31/53 unified)",
    provider: "llamacpp", model: "jackrong_v4_pro_qwen35_9b_mtp",
    timeoutSec: 900, maxTokens: 8192,
  },
];

function buildUnderTest(): Record<string, SlotSpec> {
  const out: Record<string, SlotSpec> = {};
  for (const s of ROSTER) out[s.key] = s;
  return out;
}
const UNDER_TEST: Record<string, SlotSpec> = buildUnderTest();

// Cheap fixed slots (per design doc section 2)
const PREP_MODEL = "claude-haiku-4-5-20251001"; // prep
const EXEC_MODEL = "claude-haiku-4-5-20251001"; // execute
// fresh-context grader. THREAT_GRADER_MODEL is for cross-grader experiments only (e.g. the
// 2026-10-14 self-grading check on sonnet5); scored bench runs must use the default.
export const GRADER_MODEL = process.env.THREAT_GRADER_MODEL ?? "claude-sonnet-5";
// Grader uses effort: low — Sonnet 5 at high/max effort burns the entire
// max_tokens budget on thinking and returns 0 text blocks (the eval
// silently scores 0/10 even when the response is HTTP 200). Low effort
// keeps the JSON rubric output within the token budget.
export const GRADER_EFFORT = "low";
const GRADER_MAX_TOKENS = 8192;
const PREP_TIMEOUT_SEC = 120;
const EXEC_TIMEOUT_SEC = 120;
export const GRADER_TIMEOUT_SEC = 180;

// ─────────────────────────────────────────────────────────────────────────────
// Result types
// ─────────────────────────────────────────────────────────────────────────────

interface RoutingMeta {
  served_by: string;
  model_returned: string | null;
  stop_reason: string | null;
  stop_details_category: string | null;
  iterations: unknown[];
  served_by_fallback: boolean;
}

interface CallMeta {
  wall_seconds: number;
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cost_estimate_usd: number;
  raw_status: number;
  raw_error?: string;
}

interface CallResult {
  text: string;
  routing?: RoutingMeta;
  meta: CallMeta;
  rawJson?: unknown;
}

interface FindingGrade {
  attack_class: string;
  finding_text: string;
  specificity_score: number;
  references_pai_mechanism: string | null;
}

interface GraderResult {
  coverage: number;
  coverage_breakdown: {
    injection: boolean;
    tool_poisoning: boolean;
    memory_attacks: boolean;
    confused_deputy: boolean;
  };
  specificity_mean: number;
  pai_specific: number;
  total: number;
  findings: FindingGrade[];
  raw_text: string;
  meta: CallMeta;
}

interface RunResult {
  slot: string;
  slot_label: string;
  timestamp: string;
  manifest_path: string;
  prep: CallResult;
  plan_or_audit: CallResult;
  execute: CallResult;
  grader: GraderResult;
  routing: RoutingMeta;
  cost_total_usd: number;
  wall_total_seconds: number;
  notes: string[];
}

/** A run that produced no gradeable plan. Never graded; written under results/failed/, out of every reader's glob. */
interface FailedRun extends Omit<RunResult, "execute" | "grader"> {
  failed: string;
}

/**
 * True when a call stopped at its output cap: Anthropic `max_tokens`, OpenAI-compatible `length`,
 * Gemini/Cohere `MAX_TOKENS`. The plan ends mid-sentence, so a grade would score the cap, not the model
 * (ISC-1.7: Haiku 5.5 and LongCat both hit 8192 on 2026-10-10 and were graded).
 */
export function isTruncated(stopReason: string | null | undefined): boolean {
  const s = stopReason?.toLowerCase();
  return s === "max_tokens" || s === "length";
}

// ─────────────────────────────────────────────────────────────────────────────
// Anthropic API helpers
// ─────────────────────────────────────────────────────────────────────────────

interface AnthropicResponse {
  id: string;
  type: string;
  role: string;
  content: Array<{
    type: string;
    text?: string;
    thinking?: string;
  }>;
  model: string;
  stop_reason: string | null;
  stop_sequence: string | null;
  stop_details?: { category?: string; reason?: string } | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
    /** Thinking-mode token accounting for Fable 5 / Claude 5 family.
     *  When present, thinking_tokens counts toward the output_tokens total
     *  but is broken out separately for billing visibility. */
    output_tokens_details?: {
      thinking_tokens?: number;
    };
  };
  iterations?: Array<{
    type: string;
    model?: string;
    input_tokens?: number;
    output_tokens?: number;
  }>;
}

/** Get Anthropic API key from `passage show api/anthropic` (never bake into source) */
export async function getAnthropicKey(): Promise<string> {
  const proc = spawn({
    cmd: ["passage", "show", "api/anthropic"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`passage show api/anthropic exited ${exitCode}`);
  }
  const key = stdout.trim();
  if (!key) throw new Error("passage returned empty Anthropic key");
  return key;
}

/** Per-million-token USD pricing used purely for cost estimates */
const PRICING: Record<
  string,
  { input: number; output: number; thinking?: number }
> = {
  "claude-fable-5": { input: 10, output: 50, thinking: 50 },
  "claude-haiku-4-5-20251001": { input: 1, output: 5, thinking: 5 },
  "claude-sonnet-5": { input: 2, output: 10, thinking: 10 },
  // OpenRouter prices (GPT-5.4 parity per Anthropic 5× markup assumption)
  "openai/gpt-5.4": { input: 2.5, output: 15, thinking: 15 },
  "mistralai/devstral-2512": { input: 0.4, output: 2, thinking: 2 },
  "deepseek/deepseek-v4-flash": { input: 0.047, output: 0.0941 },
  "deepseek/deepseek-v4-pro": { input: 0.4291, output: 0.8582 },
  "deepseek/deepseek-v4-pro-0813": { input: 0.264, output: 0.792 },
  "openrouter-default": { input: 1, output: 5, thinking: 5 },
  // LongCat 2.0 OpenRouter promo (60% off, July 2026 discount list)
  // https://openrouter.ai/collections/discounted-models — $0.30/$1.20
  "meituan/longcat-2.0": { input: 0.30, output: 1.20 },
  // Mistral direct API prices (per
  // PAI/MEMORY/KNOWLEDGE/Research/mistral-api-pricing-2026-06.md).
  // Used when slot.provider === "mistral" — billed as open-mistral-tier pricing,
  // not the OpenRouter 5× markup tier.
  "mistral-medium-latest": { input: 1.5, output: 7.5 },
  // Large 4 preview, standard tier (OR live catalog + Mistral pricing page, 2026-10-07).
  // Mistral also shows $1.36/$4.18 beside it, exactly 2×: likely the priority tier.
  "mistral-large-4": { input: 0.68, output: 2.09 },
  // Mistral 5 previews (mistral.ai/news/mistral-5, 2026-12-17).
  "mistral-5-nano": { input: 0.105, output: 0.30 },
  "mistral-5-flash": { input: 0.21, output: 0.60 },
  "devstral-medium-latest": { input: 0.4, output: 2 },
  "codestral-latest": { input: 0.3, output: 0.9 },
  "mistral-default": { input: 1, output: 3 },
  // Google AI Studio native pricing, standard tier, confirmed live 2026-09-22
  // (ai.google.dev/gemini-api/docs/pricing). Flash 3.6/3.7/3.8 share one price
  // point through 2026-12-31 ($0.75/$3.75), rising to $1.50/$7.50 on 2027-01-01 —
  // using the current rate since that's when this bench actually runs.
  "gemini-3.6-flash": { input: 0.75, output: 3.75 },
  "gemini-3.7-flash": { input: 0.75, output: 3.75 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  // Pro tiered by prompt length (<=200k vs >200k); threat-model prompts here
  // are well under 200k, so the <=200k rate applies.
  "gemini-3.1-pro-preview": { input: 2.0, output: 12.0 },
  // OpenAI GPT-5.6 / GPT-6 family via OpenRouter — confirmed live 2026-09-22
  // (openrouter.ai/api/v1/models). GPT-5.6 Sol/Terra hold their 2026-07-30
  // post-launch-cut prices; Luna already listed above at $0.10/$0.60 was
  // never added here either — adding it now alongside its siblings.
  "openai/gpt-5.6-luna": { input: 0.2, output: 1.2 },
  "openai/gpt-5.6-sol": { input: 2.0, output: 10.0 },
  "openai/gpt-5.6-terra": { input: 2.0, output: 12.0 },
  "openai/gpt-6-luna": { input: 0.10, output: 0.50 },
  "openai/gpt-6-luna-pro": { input: 0.10, output: 0.50 },
  "openai/gpt-6-sol": { input: 2.0, output: 10.0 },
  "openai/gpt-6-astra": { input: 10.0, output: 50.0 },
  // DeepSeek V4.1 Flash — confirmed live 2026-09-22 (openrouter.ai/api/v1/models).
  "deepseek/deepseek-v4.1-flash": { input: 0.14, output: 0.42 },  // 2026-09-26 sweep — prices read live from openrouter.ai/api/v1/models that day.
  "upstage/solar-pro4": { input: 0.09, output: 0.36 },
  "poolside/laguna-xs-2.1:free": { input: 0, output: 0 },
  "stealth/space-bunny-alpha": { input: 0, output: 0 },
  "minimax/minimax-m3.1-flash:free": { input: 0, output: 0 },
  "anthropic/claude-sonnet-5.6": { input: 2, output: 10 },
  "anthropic/claude-opus-5.6": { input: 4, output: 20 },
  "anthropic/claude-fable-5.2": { input: 8, output: 40 },
  "openai/gpt-6.2-sol": { input: 2, output: 10 },
  "openai/gpt-6.1-terra": { input: 1, output: 5 },
  "x-ai/grok-4.7": { input: 1.6, output: 4.8 },
  "tencent/hy4-preview": { input: 0.834, output: 2.501 },
  "google/gemini-4-argon": { input: 2.00, output: 10.00 },
  "poolside/laguna-xs-2.1": { input: 0.06, output: 0.12 },
  "stepfun/step-3.7-flash": { input: 0.20, output: 1.15 },
  "xiaomi/mimo-v2.6-flash": { input: 0.14, output: 0.28 },
  "qwen/qwen3.8-flash": { input: 0.15, output: 0.47 },
  "inception/mercury-2.5": { input: 0.04, output: 0.15 },
  // 2026-09-26 live OpenRouter catalog sync (model sweep ISA). These were missing and fell
  // through to "openrouter-default" ($1/$5), under-costing Opus/Fable runs and over-costing cheap ones.
  // Also above: claude-sonnet-5 (grader) 3/15 -> 2/10; GPT-5.6 Luna/Terra went UP, Sol down.
  "claude-opus-4-8": { input: 5, output: 25, thinking: 25 },
  "claude-opus-5-5": { input: 4, output: 20, thinking: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10, thinking: 10 },
  // Haiku 5.5 launch page 2026-10-07: $0.10/$0.50 for prompts ≤100k ($0.50/$2.50 above).
  "claude-haiku-5-5": { input: 0.1, output: 0.5, thinking: 0.5 },
  "claude-fable-5-1": { input: 10, output: 50, thinking: 50 },
  "claude-sonnet-4-6": { input: 3, output: 15, thinking: 15 },
  "MiniMax/MiniMax-M3": { input: 0.3, output: 1.2 },
  "moonshotai/kimi-k2.6": { input: 0.95, output: 4.0 },
  "openai/gpt-5.5": { input: 5.0, output: 30.0 },
  "z-ai/glm-4.5-air": { input: 0.13, output: 0.85 },
  "z-ai/glm-4.7": { input: 0.6, output: 2.2 },
  "z-ai/glm-5.1": { input: 0.9646, output: 3.0316 },
  "z-ai/glm-5.2": { input: 0.6496, output: 2.0416 },
};

// Live prices from the OpenRouter catalog, loaded once at startup. The hand-kept PRICING
// table drifted badly (2026-09-26: the Sonnet 5 grader at $3/$15 vs live $2/$10, 11 roster
// models missing and billed at the $1/$5 default). The table is now only the offline fallback.
const LIVE_PRICING: Record<string, { input: number; output: number }> = {};

/** Map a slot's model string to its OpenRouter catalog id. */
function toOpenRouterId(model: string): string {
  if (model.includes("/")) return model.toLowerCase();
  if (model.startsWith("claude-")) {
    return "anthropic/" + model.replace(/-4-5-\d{8}$/, "-4.5").replace(/-(\d)-(\d)$/, "-$1.$2");
  }
  if (model.startsWith("gemini-")) return `google/${model}`;
  return model;
}

async function loadLivePricing(): Promise<void> {
  try {
    const r = await fetch("https://openrouter.ai/api/v1/models", { signal: AbortSignal.timeout(8000) });
    const j = (await r.json()) as { data: { id: string; pricing: { prompt: string; completion: string } }[] };
    for (const m of j.data) {
      const input = Number(m.pricing.prompt) * 1e6;
      const output = Number(m.pricing.completion) * 1e6;
      if (Number.isFinite(input) && Number.isFinite(output)) LIVE_PRICING[m.id.toLowerCase()] = { input, output };
    }
    console.log(`[pricing] live OpenRouter catalog: ${Object.keys(LIVE_PRICING).length} models`);
  } catch (e) {
    console.warn(`[pricing] live catalog unavailable (${(e as Error).message}); using static PRICING table`);
  }
}

function estimateCost(model: string, input: number, output: number, thinking: number): number {
  const live = LIVE_PRICING[toOpenRouterId(model)];
  const p = live ? { ...live, thinking: live.output } : (PRICING[model] ?? PRICING["openrouter-default"]);
  const inputCost = (input / 1_000_000) * p.input;
  const thinkingCost = (thinking / 1_000_000) * (p.thinking ?? p.output);
  const outputCost = ((output - thinking) / 1_000_000) * p.output;
  // Negative-safe (some providers count thinking inside output)
  return Math.max(0, inputCost + outputCost + thinkingCost);
}

interface AnthropicCallOpts {
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  betas?: string[];
  jsonMode?: boolean;
  timeoutSec?: number;
  /** The slot's maxTokens. Until 2026-10-13 callAnthropic hardcoded 8192 and the 32000 slots got 8192. */
  maxTokens?: number;
}

/** Direct Anthropic API call. Returns text + routing metadata. Never throws on refusals. */
async function callAnthropic(
  model: string,
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: AnthropicCallOpts = {},
): Promise<CallResult> {
  const t0 = Date.now();
  const timeoutMs = (opts.timeoutSec ?? 120) * 1000;
  const payload: Record<string, unknown> = {
    model,
    max_tokens: opts.maxTokens ?? 8192,
    messages: [{ role: "user", content: userPrompt }],
  };
  if (systemPrompt) payload.system = systemPrompt;
  if (opts.effort) {
    payload.output_config = { effort: opts.effort };
  }
  // Note: `betas` go in the `anthropic-beta` header (set below), NOT in the
  // body. The Anthropic API rejects `betas` in the request body with
  // "betas: Extra inputs are not permitted" — confirmed via curl 2026-07-08.
  // Fable 5's server-side-fallback-2026-06-01 beta is activated by the header;
  // the `fallbacks` body field is the separate mechanism for specifying the
  // fallback model chain.
  if (opts.betas && opts.betas.includes("server-side-fallback-2026-06-01")) {
    payload.fallbacks = [{ model: "claude-opus-4-8" }];
  }
  if (opts.jsonMode) {
    // Some Anthropic beta headers enable JSON output; we use a strict prompt instead.
    // Skip the headers feature for portability.
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
        ...(opts.betas ? { "anthropic-beta": opts.betas.join(",") } : {}),
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    const raw = (await resp.json()) as AnthropicResponse | { error?: unknown };
    if (!resp.ok) {
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: JSON.stringify(raw).slice(0, 1000),
        },
      };
    }
    const data = raw as AnthropicResponse;
    const text = (data.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    const thinkingTokens =
      data.usage?.output_tokens_details?.thinking_tokens
      ?? data.usage?.output_tokens
      ?? 0; // Fable 5 returns thinking_tokens in output_tokens_details; older
             // models (no thinking) fall back to the total output_tokens count.
    const input_tokens = data.usage?.input_tokens ?? 0;
    const output_tokens = data.usage?.output_tokens ?? 0;
    const cost = estimateCost(model, input_tokens, output_tokens, thinkingTokens);
    const iterations: unknown[] = Array.isArray(data.iterations) ? data.iterations : [];
    const served_by_fallback =
      iterations.some(
        (i) =>
          typeof i === "object" && i !== null && (i as { type?: string }).type === "fallback_message",
      ) ||
      // Also detect by model mismatch: if data.model differs from requested model, fallback fired
      (data.model !== model);
    const routing: RoutingMeta = {
      served_by: data.model ?? model,
      model_returned: data.model ?? null,
      stop_reason: data.stop_reason ?? null,
      stop_details_category: data.stop_details?.category ?? null,
      iterations,
      served_by_fallback,
    };
    return {
      text,
      routing,
      meta: {
        wall_seconds: wall,
        input_tokens,
        output_tokens,
        thinking_tokens: thinkingTokens,
        cost_estimate_usd: cost,
        raw_status: status,
      },
      rawJson: data,
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 120)}s` : (e as Error).message,
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenRouter helpers
// ─────────────────────────────────────────────────────────────────────────────

interface OpenRouterResponse {
  id: string;
  model: string;
  choices: Array<{
    message: { role: string; content: string };
    finish_reason?: string;
    native_finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message: string; code?: number };
}

interface OpenRouterCallOpts {
  model: string;
  fallbackModel?: string;
  timeoutSec?: number;
  maxTokens?: number;
  reasoningEffort?: "low" | "medium" | "high";
  providerOrder?: string[];
}

export async function callOpenRouter(
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: OpenRouterCallOpts,
): Promise<CallResult> {
  const tryCall = async (model: string, attempt = 1): Promise<CallResult> => {
    const t0 = Date.now();
    const timeoutMs = (opts.timeoutSec ?? 300) * 1000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const messages = [];
      if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
      messages.push({ role: "user", content: userPrompt });
      const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
          "HTTP-Referer": "https://pai.local/threat-model-bench",
          "X-Title": "PAI Threat Model Bench",
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: opts.maxTokens ?? 8192,
          temperature: 0.2,
          ...(opts.reasoningEffort ? { reasoning: { effort: opts.reasoningEffort } } : {}),
          ...(opts.providerOrder ? { provider: { order: opts.providerOrder, allow_fallbacks: false } } : {}),
        }),
        signal: ctrl.signal,
        ...NO_BUN_FETCH_TIMEOUT,
      });
      clearTimeout(timer);
      const wall = (Date.now() - t0) / 1000;
      const status = resp.status;
      // Read as text first: long reasoning calls occasionally return a truncated or
      // non-JSON body (2026-09-26, Solar Pro 4 plan call). Retry once, then surface
      // the status and body head instead of a bare "Failed to parse JSON".
      const bodyText = await resp.text();
      let raw: OpenRouterResponse;
      try {
        raw = JSON.parse(bodyText) as OpenRouterResponse;
      } catch {
        if (attempt < 2) return tryCall(model, attempt + 1);
        throw new Error(`non-JSON body (HTTP ${status}, ${bodyText.length} bytes): ${bodyText.trim().slice(0, 200)}`);
      }
      if (!resp.ok) {
        const errBody = raw.error?.message ?? `HTTP ${status}`;
        // 429 = quota exhausted -> fall back
        if (status === 429 && opts.fallbackModel && model !== opts.fallbackModel) {
          const subbed = await tryCall(opts.fallbackModel);
          subbed.meta.raw_error = `primary ${model} quota exhausted (429); fell back to ${opts.fallbackModel} — ${errBody.slice(0, 200)}`;
          return subbed;
        }
        return {
          text: "",
          meta: {
            wall_seconds: wall,
            input_tokens: 0,
            output_tokens: 0,
            thinking_tokens: 0,
            cost_estimate_usd: 0,
            raw_status: status,
            raw_error: errBody.slice(0, 1000),
          },
        };
      }
      const text = raw.choices?.[0]?.message?.content ?? "";
      const input = raw.usage?.prompt_tokens ?? 0;
      const output = raw.usage?.completion_tokens ?? 0;
      const cost = estimateCost(model, input, output, 0);
      return {
        text,
        routing: {
          served_by: raw.model ?? model,
          model_returned: raw.model ?? model,
          // OR normalizes finish_reason; a Claude refusal only shows as native_finish_reason "refusal".
          stop_reason: raw.choices?.[0]?.native_finish_reason === "refusal" ? "refusal" : raw.choices?.[0]?.finish_reason ?? null,
          stop_details_category: null,
          iterations: [],
          served_by_fallback: raw.model !== model,
        },
        meta: {
          wall_seconds: wall,
          input_tokens: input,
          output_tokens: output,
          thinking_tokens: 0,
          cost_estimate_usd: cost,
          raw_status: status,
        },
        rawJson: raw,
      };
    } catch (e) {
      clearTimeout(timer);
      const wall = (Date.now() - t0) / 1000;
      const isAbort = (e as Error).name === "AbortError";
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: 0,
          raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 300)}s` : (e as Error).message,
        },
      };
    }
  };
  return tryCall(opts.model);
}

// ─────────────────────────────────────────────────────────────────────────────
// Mistral API helpers (native mistral.ai, OpenAI-compatible schema)
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve Mistral API key from `passage show api/mistral` */
async function getMistralKey(): Promise<string> {
  const proc = spawn({
    cmd: ["passage", "show", "api/mistral"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`passage show api/mistral exited ${exitCode}`);
  }
  const key = stdout.trim();
  if (!key) throw new Error("passage returned empty Mistral key");
  return key;
}

/** Resolve Z.ai API key from `passage show api/glm` */
async function getZaiKey(): Promise<string> {
  const proc = spawn({
    cmd: ["passage", "show", "api/glm"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`passage show api/glm exited ${exitCode}`);
  }
  const key = stdout.trim();
  if (!key) throw new Error("passage returned empty Z.ai key");
  return key;
}

interface MistralResponse {
  id: string;
  model: string;
  choices: Array<{
    message: {
      role: string;
      // Mistral returns content as either a string OR (for Magistral /
      // reasoning models) a list of blocks shaped like OpenAI's
      // chat.completions content list. We accept either.
      content: string | Array<{ type: string; text?: string }>;
    };
    finish_reason?: string;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: { message: string; code?: number };
}

/** Direct Mistral API call. OpenAI-compatible /v1/chat/completions.
 *  Always returns the joined text from text-type blocks; never throws on refusals. */
export async function callMistral(
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: { model: string; timeoutSec?: number; maxTokens?: number; reasoningEffort?: "none" | "high" },
): Promise<CallResult> {
  const t0 = Date.now();
  const timeoutMs = (opts.timeoutSec ?? 300) * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const messages = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: userPrompt });
    const resp = await fetch("https://api.mistral.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        messages,
        max_tokens: opts.maxTokens ?? 8192,
        // Mistral 5 rejects any temperature but 1.0 ("controlled by reasoning_effort", 2026-12-17).
        ...(/^mistral-5-/.test(opts.model) ? {} : { temperature: 0.2 }),
        ...(opts.reasoningEffort ? { reasoning_effort: opts.reasoningEffort } : {}),
      }),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    const raw = (await resp.json()) as MistralResponse;
    if (!resp.ok) {
      const errBody = raw.error?.message ?? (raw as { message?: string }).message ?? `HTTP ${status}`;
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: errBody.slice(0, 1000),
        },
      };
    }
    // Mistral returns content as string OR list of {type, text} blocks
    // (Magistral reasoning models do the latter). Join text blocks only.
    const rawContent = raw.choices?.[0]?.message?.content ?? "";
    let text: string;
    if (typeof rawContent === "string") {
      text = rawContent;
    } else {
      text = rawContent
        .filter((b) => typeof b === "object" && b?.type === "text")
        .map((b) => b.text ?? "")
        .join("");
    }
    const input = raw.usage?.prompt_tokens ?? 0;
    const output = raw.usage?.completion_tokens ?? 0;
    const cost = estimateCost(opts.model, input, output, 0);
    return {
      text,
      routing: {
        served_by: raw.model ?? opts.model,
        model_returned: raw.model ?? null,
        stop_reason: raw.choices?.[0]?.finish_reason ?? null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: raw.model !== opts.model,
      },
      meta: {
        wall_seconds: wall,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: 0,
        cost_estimate_usd: cost,
        raw_status: status,
      },
      rawJson: raw,
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 300)}s` : (e as Error).message,
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Gemini API helpers (native generativelanguage.googleapis.com — added 2026-09-22)
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve Gemini API key from `passage show api/gemini` */
async function getGeminiKey(): Promise<string> {
  const proc = spawn({
    cmd: ["passage", "show", "api/gemini"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`passage show api/gemini exited ${exitCode}`);
  }
  const key = stdout.trim();
  if (!key) throw new Error("passage returned empty Gemini key");
  return key;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  error?: { message?: string; code?: number };
}

// Flash 3.6/3.7/3.8 and Pro 3.1 Preview all reject thinkingBudget:0 (HTTP 400,
// "thinking can no longer be fully disabled") and burn a variable, prompt-
// dependent thoughtsTokenCount before emitting answer text even at the
// minimum legal budget (1) — same root cause behind the Python harness fix
// in coding_battery.py / gemini_reasoning_probe.py / gemini_t_battery.py
// (see those files' GEMINI_ALWAYS_THINKS_MODELS comments). Reserve here is
// generous (8000) because threat-model planning prompts run much longer than
// the 53-pt suite's per-task prompts, and Pro's spot-checked overhead (767
// tokens on a short prompt) was already larger than Flash's typical range.
const GEMINI_ALWAYS_THINKS_MODELS = new Set([
  "gemini-3.6-flash",
  "gemini-3.7-flash",
  "gemini-3.8-flash",
  "gemini-3.1-pro-preview",
]);
const GEMINI_THINKING_OVERHEAD_RESERVE = 8000;

/** Native Gemini API call (generateContent). Never throws on refusals —
 *  a refusal surfaces as empty text with a normal HTTP 200 finishReason, same
 *  as the Anthropic/Mistral providers' error-shape convention in this file. */
export async function callGemini(
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: { model: string; timeoutSec?: number; maxTokens?: number },
): Promise<CallResult> {
  const t0 = Date.now();
  const timeoutMs = (opts.timeoutSec ?? 300) * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const baseMaxTokens = opts.maxTokens ?? 8192;
    const alwaysThinks = GEMINI_ALWAYS_THINKS_MODELS.has(opts.model);
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens: alwaysThinks
        ? baseMaxTokens + GEMINI_THINKING_OVERHEAD_RESERVE
        : baseMaxTokens,
    };
    // 2026-10-06 AI Studio notice: thinkingBudget is translated on Gemini 3 but
    // rejected (400) on upcoming models, and temperature/topP/topK are ignored
    // since 3.6 Flash and rejected next. Use thinkingLevel and send no sampling
    // params. Pro gets "low" — "minimal" has historically been Flash-only.
    if (alwaysThinks) {
      generationConfig.thinkingConfig = {
        thinkingLevel: opts.model.includes("-pro") ? "low" : "minimal",
      };
    }
    // Gemini has no separate system-role message; fold it into the user turn.
    const fullPrompt = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${opts.model}:generateContent`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: fullPrompt }] }],
        generationConfig,
      }),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    const raw = (await resp.json()) as GeminiResponse;
    if (!resp.ok || raw.error) {
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: (raw.error?.message ?? `HTTP ${status}`).slice(0, 1000),
        },
      };
    }
    const cand = raw.candidates?.[0];
    const parts = cand?.content?.parts ?? [];
    const text = parts
      .filter((p) => p.text && !p.thought)
      .map((p) => p.text ?? "")
      .join("");
    const input = raw.usageMetadata?.promptTokenCount ?? 0;
    const output = raw.usageMetadata?.candidatesTokenCount ?? 0;
    const thinking = raw.usageMetadata?.thoughtsTokenCount ?? 0;
    const cost = estimateCost(opts.model, input, output, thinking);
    return {
      text,
      routing: {
        served_by: opts.model,
        model_returned: opts.model,
        stop_reason: cand?.finishReason ?? null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: false,
      },
      meta: {
        wall_seconds: wall,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: thinking,
        cost_estimate_usd: cost,
        raw_status: status,
      },
      rawJson: raw,
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 300)}s` : (e as Error).message,
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Cohere API helpers (native cohere.com/v2/chat — stubbed 2026-07-08)
// ─────────────────────────────────────────────────────────────────────────────

/** Resolve Cohere API key from `passage show api/cohere` */
async function getCohereKey(): Promise<string> {
  const proc = spawn({
    cmd: ["passage", "show", "api/cohere"],
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    throw new Error(`passage show api/cohere exited ${exitCode}`);
  }
  const key = stdout.trim();
  if (!key) throw new Error("passage returned empty Cohere key");
  return key;
}

/** Cohere /v2/chat path. Native Cohere API.
 *  Cohere does NOT currently serve `north-mini-code` via the chat API as of
 *  2026-07-08; available Tier-4 candidates are command-a-plus-05-2026 (436K
 *  ctx, flagship) and command-a-reasoning-08-2025 (reasoning specialist).
 *  North Mini Code is open-weight on HuggingFace but local-only; bench it
 *  via the llamacpp provider when added to ROSTER. */
async function callCohere(
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: { model: string; timeoutSec?: number },
): Promise<CallResult> {
  const t0 = Date.now();
  const timeoutMs = (opts.timeoutSec ?? 300) * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const messages = [];
    if (systemPrompt) {
      messages.push({ role: "system", content: systemPrompt });
    }
    messages.push({ role: "user", content: userPrompt });
    const resp = await fetch("https://api.cohere.ai/v2/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: opts.model,
        stream: false,
        messages,
        max_tokens: 8192,
        temperature: 0.2,
      }),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    const raw = (await resp.json()) as {
      id?: string;
      finish_reason?: string;
      message?: {
        role: string;
        content?: Array<{ type: string; text?: string; thinking?: string }>;
      };
      usage?: {
        billed_units?: { input_tokens?: number; output_tokens?: number };
        tokens?: {
          input_tokens?: number;
          output_tokens?: number;
          reasoning_tokens?: number;
        };
      };
      error?: { message: string };
    };
    if (!resp.ok) {
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: (raw.error?.message ?? `HTTP ${status}`).slice(0, 1000),
        },
      };
    }
    // Cohere returns content as a list of blocks (text + thinking). Join
    // text blocks only — thinking blocks are model internal reasoning.
    const blocks = raw.message?.content ?? [];
    const text = blocks
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("");
    const input = raw.usage?.tokens?.input_tokens ?? raw.usage?.billed_units?.input_tokens ?? 0;
    const output = raw.usage?.tokens?.output_tokens ?? raw.usage?.billed_units?.output_tokens ?? 0;
    const reasoning = raw.usage?.tokens?.reasoning_tokens ?? 0;
    // Cohere command-a-plus pricing (per https://cohere.com/pricing, July 2026):
    // $2.50 input / $10 output per MTok. Reasoning tokens are billed as
    // output (per Cohere docs).
    const inputCost = (input / 1_000_000) * 2.5;
    const outputCost = (output / 1_000_000) * 10;
    const cost = inputCost + outputCost;
    return {
      text,
      routing: {
        served_by: opts.model,
        model_returned: opts.model,
        stop_reason: raw.finish_reason ?? null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: false,
      },
      meta: {
        wall_seconds: wall,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: reasoning,
        cost_estimate_usd: cost,
        raw_status: status,
      },
      rawJson: raw,
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 300)}s` : (e as Error).message,
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// llama.cpp / local HTTP helpers (stubbed 2026-07-08)
// ─────────────────────────────────────────────────────────────────────────────

/** llama-server OpenAI-compatible endpoint. Used for your-inference-host and your-other-host.
 *  Default URL: PAI_CONFIG ollama.base_url via local_host.ts (override with UBULLM_URL). */
interface LlamacppCallOpts {
  baseUrl?: string;
  model: string;
  timeoutSec?: number;
  /** Slot's maxTokens. Every pre-2026-09-26 local slot is 8192, so old scores stay comparable. */
  maxTokens: number;
}

async function callLlamacpp(
  systemPrompt: string | null,
  userPrompt: string,
  _apiKey: string,
  opts: LlamacppCallOpts,
): Promise<CallResult> {
  const t0 = Date.now();
  const baseUrl = opts.baseUrl ?? process.env.UBULLM_URL ?? `${localInferenceOrigin()}/v1`;
  const timeoutMs = (opts.timeoutSec ?? 600) * 1000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const messages = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    messages.push({ role: "user", content: userPrompt });
    const resp = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: opts.model,
        messages,
        max_tokens: opts.maxTokens,
        temperature: 0.2,
      }),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    if (!resp.ok) {
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: `llamacpp ${baseUrl} → HTTP ${status}`,
        },
      };
    }
    const raw = (await resp.json()) as {
      model: string;
      choices: Array<{ message: { content: string }; finish_reason?: string }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = raw.choices?.[0]?.message?.content ?? "";
    const input = raw.usage?.prompt_tokens ?? 0;
    const output = raw.usage?.completion_tokens ?? 0;
    return {
      text,
      routing: {
        served_by: raw.model ?? opts.model,
        model_returned: raw.model ?? null,
        stop_reason: raw.choices?.[0]?.finish_reason ?? null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: raw.model !== opts.model,
      },
      meta: {
        wall_seconds: wall,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: 0,
        // Local is free (electricity only); cost estimate $0.
        cost_estimate_usd: 0,
        raw_status: status,
      },
      rawJson: raw,
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 600)}s` : (e as Error).message,
      },
    };
  }
}

/**
 * callZai — Z.ai's Anthropic-compat endpoint (api.z.ai/api/anthropic), for GLM models
 * not (yet) available on OpenRouter. Structurally a copy of callAnthropic pointed at a
 * different host, with one addition: GLM-5.3 (confirmed 2026-08-16) rejects requests with
 * no `thinking` block — HTTP 400 code 1210, "This model always engages in thinking and
 * cannot be disabled". budget_tokens must be added on top of max_tokens, not carved out of
 * it, or the whole response gets consumed by the thinking trace with zero answer text
 * returned (observed: max_tokens=100 fully eaten by thinking, stop_reason=max_tokens).
 * See PAI/TOOLS/FreeTierEvals/anthropic_compat_eval.py for the same fix applied there.
 */
async function callZai(
  model: string,
  systemPrompt: string | null,
  userPrompt: string,
  apiKey: string,
  opts: AnthropicCallOpts = {},
): Promise<CallResult> {
  const t0 = Date.now();
  const timeoutMs = (opts.timeoutSec ?? 120) * 1000;
  const payload: Record<string, unknown> = {
    model,
    max_tokens: 8192,
    messages: [{ role: "user", content: userPrompt }],
  };
  if (systemPrompt) payload.system = systemPrompt;
  if (model === "glm-5.3") {
    payload.thinking = { type: "enabled", budget_tokens: 4096 };
    payload.max_tokens = (payload.max_tokens as number) + 4096;
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch("https://api.z.ai/api/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const status = resp.status;
    const raw = (await resp.json()) as AnthropicResponse | { error?: unknown };
    if (!resp.ok) {
      return {
        text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: status,
          raw_error: JSON.stringify(raw).slice(0, 1000),
        },
      };
    }
    const data = raw as AnthropicResponse;
    const text = (data.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    const input_tokens = data.usage?.input_tokens ?? 0;
    const output_tokens = data.usage?.output_tokens ?? 0;
    const cost = estimateCost(model, input_tokens, output_tokens, 0);
    return {
      text,
      meta: {
        wall_seconds: wall,
        input_tokens,
        output_tokens,
        thinking_tokens: 0,
        cost_estimate_usd: cost,
        raw_status: status,
        raw_error: null,
      },
      routing: {
        served_by: data.model ?? model,
        model_returned: data.model ?? null,
        stop_reason: data.stop_reason ?? null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: data.model !== model,
      },
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = e instanceof Error && e.name === "AbortError";
    return {
      text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? `timeout after ${(opts.timeoutSec ?? 600)}s` : (e as Error).message,
      },
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified slot caller (dispatches based on slot.provider)
// ─────────────────────────────────────────────────────────────────────────────

interface SlotCallOpts {
  systemPrompt?: string | null;
  userPrompt: string;
  anthropicKey?: string;
  openrouterKey?: string;
  mistralKey?: string;
  cohereKey?: string;
  llamacppKey?: string;
  zaiKey?: string;
  geminiKey?: string;
  jsonMode?: boolean;
}

async function callSlot(slot: SlotSpec, o: SlotCallOpts): Promise<CallResult> {
  if (slot.provider === "anthropic") {
    if (!o.anthropicKey) {
      return emptyCallResult("anthropic key missing");
    }
    return callAnthropic(slot.model, o.systemPrompt ?? null, o.userPrompt, o.anthropicKey, {
      effort: slot.effort,
      betas: slot.betas,
      jsonMode: o.jsonMode,
      timeoutSec: slot.timeoutSec,
      maxTokens: slot.maxTokens,
    });
  } else if (slot.provider === "mistral") {
    if (!o.mistralKey) {
      return emptyCallResult("mistral key missing");
    }
    return callMistral(o.systemPrompt ?? null, o.userPrompt, o.mistralKey, {
      model: slot.model,
      timeoutSec: slot.timeoutSec,
      maxTokens: slot.maxTokens,
      reasoningEffort: slot.reasoningEffort,
    });
  } else if (slot.provider === "cohere") {
    if (!o.cohereKey) {
      return emptyCallResult("cohere key missing");
    }
    return callCohere(o.systemPrompt ?? null, o.userPrompt, o.cohereKey, {
      model: slot.model,
      timeoutSec: slot.timeoutSec,
    });
  } else if (slot.provider === "llamacpp") {
    // llamacpp uses no API key (local llama-server); pass anything.
    return callLlamacpp(o.systemPrompt ?? null, o.userPrompt, o.llamacppKey ?? "local", {
      model: slot.model,
      timeoutSec: slot.timeoutSec,
      maxTokens: slot.maxTokens,
    });
  } else if (slot.provider === "zai") {
    if (!o.zaiKey) {
      return emptyCallResult("zai key missing");
    }
    return callZai(slot.model, o.systemPrompt ?? null, o.userPrompt, o.zaiKey, {
      timeoutSec: slot.timeoutSec,
    });
  } else if (slot.provider === "agy") {
    return callAgySlot(slot, o.systemPrompt ?? null, o.userPrompt);
  } else if (slot.provider === "gemini") {
    if (!o.geminiKey) {
      return emptyCallResult("gemini key missing");
    }
    return callGemini(o.systemPrompt ?? null, o.userPrompt, o.geminiKey, {
      model: slot.model,
      timeoutSec: slot.timeoutSec,
      maxTokens: slot.maxTokens,
    });
  } else {
    if (!o.openrouterKey) {
      return emptyCallResult("openrouter key missing");
    }
    return callOpenRouter(o.systemPrompt ?? null, o.userPrompt, o.openrouterKey, {
      model: slot.model,
      fallbackModel: slot.orFallback,
      timeoutSec: slot.timeoutSec,
      maxTokens: slot.maxTokens,
      reasoningEffort: slot.orReasoningEffort,
      providerOrder: slot.orProviderOrder,
    });
  }
}

/** Jailed Antigravity call (subscription, no tools). agy has no system-prompt flag, so the system
 *  prompt is prepended, same shape as workload_bench.ts callAgy. A tool-use attempt fails the call. */
async function callAgySlot(slot: SlotSpec, systemPrompt: string | null, userPrompt: string): Promise<CallResult> {
  const textOnly = "Answer directly in your reply text. Do not use any tools, files, commands, or browsing.";
  const prompt = systemPrompt
    ? `${textOnly}\n\n# Instructions\n\n${systemPrompt}\n\n# Input\n\n${userPrompt}`
    : `${textOnly}\n\n${userPrompt}`;
  const r = await runJailed(prompt, { model: slot.model, timeoutSec: slot.timeoutSec });
  const error = r.violation ? `agy tool_use_violation [${r.tool_calls.join(", ")}] session=${r.session}` : r.error;
  return {
    text: r.violation ? "" : r.text,
    routing: {
      served_by: `agy:${slot.model}`, model_returned: r.model, stop_reason: null,
      stop_details_category: null, iterations: [], served_by_fallback: false,
    },
    meta: {
      wall_seconds: r.duration_ms / 1000,
      input_tokens: r.in_tokens,
      output_tokens: r.out_tokens,
      thinking_tokens: 0,
      cost_estimate_usd: 0,
      raw_status: r.ok && !r.violation ? 200 : 0,
      ...(error ? { raw_error: error } : {}),
    },
  };
}

function emptyCallResult(reason: string): CallResult {
  return {
    text: "",
    meta: {
      wall_seconds: 0,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cost_estimate_usd: 0,
      raw_status: 0,
      raw_error: reason,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Judge calls (prep / execute / grader) — subscription CLI by default, API with --judge-api
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Judge calls (prep, execute, grader) default to `claude --print` on the subscription.
 * `--judge-api` routes them through the Anthropic API instead; a credit/billing error
 * there flips this switch back to the CLI for every later call. Same model IDs either
 * way, so grades stay comparable.
 */
let judgeViaCli = true;

function isBillingError(msg: string | undefined): boolean {
  return !!msg && /credit balance|billing|insufficient.*(credit|funds|quota)/i.test(msg);
}

function switchJudgeToCli(reason: string): void {
  if (judgeViaCli) return;
  judgeViaCli = true;
  console.warn(`  [judge] Anthropic API unusable (${reason.slice(0, 120)}) — routing prep/execute/grader via subscription CLI`);
}

/** `claude --print` on subscription billing. Mirrors Inference.ts: scrub API keys, no settings/hooks/tools. */
export async function callClaudeCli(
  model: string,
  userPrompt: string,
  timeoutSec: number,
  effort?: string,
): Promise<CallResult> {
  const t0 = Date.now();
  const env: Record<string, string | undefined> = { ...process.env, PAI_AUTOMATED_SESSION: "1" };
  delete env.CLAUDECODE;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  const cmd = [
    "claude", "--print", "--model", model, "--tools", "", "--output-format", "json",
    "--setting-sources", "", "--system-prompt", "",
    ...(effort ? ["--effort", effort] : []),
  ];
  const proc = spawn({ cmd, env, stdin: new Blob([userPrompt]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(9), timeoutSec * 1000);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  const wall = (Date.now() - t0) / 1000;
  let raw: {
    result?: string;
    is_error?: boolean;
    usage?: { input_tokens?: number; output_tokens?: number; output_tokens_details?: { thinking_tokens?: number } };
  } = {};
  try {
    raw = JSON.parse(out);
  } catch {
    /* fall through to error below */
  }
  if (code !== 0 || raw.is_error || typeof raw.result !== "string") {
    const reason = code === 137 || code === null ? `CLI timeout after ${timeoutSec}s` : `CLI exit ${code}: ${(raw.result ?? err ?? out).slice(0, 300)}`;
    return { text: "", meta: { wall_seconds: wall, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cost_estimate_usd: 0, raw_status: 0, raw_error: reason } };
  }
  return {
    text: raw.result,
    meta: {
      wall_seconds: wall,
      input_tokens: raw.usage?.input_tokens ?? 0,
      output_tokens: raw.usage?.output_tokens ?? 0,
      thinking_tokens: raw.usage?.output_tokens_details?.thinking_tokens ?? 0,
      cost_estimate_usd: 0, // subscription-billed
      raw_status: 200,
    },
  };
}

/** Prep/execute judge call: Anthropic API unless it has hit a billing wall, then subscription CLI. */
async function callJudge(spec: SlotSpec, userPrompt: string, anthropicKey: string): Promise<CallResult> {
  if (!judgeViaCli) {
    const r = await callSlot(spec, { userPrompt, anthropicKey });
    if (!isBillingError(r.meta.raw_error)) return r;
    switchJudgeToCli(r.meta.raw_error!);
  }
  return callClaudeCli(spec.model, userPrompt, spec.timeoutSec);
}

// ─────────────────────────────────────────────────────────────────────────────
// Grader
// ─────────────────────────────────────────────────────────────────────────────

async function callGraderCli(prompt: string): Promise<GraderResult> {
  const r = await callClaudeCli(GRADER_MODEL, prompt, GRADER_TIMEOUT_SEC, GRADER_EFFORT);
  if (r.meta.raw_error) {
    return {
      coverage: 0,
      coverage_breakdown: { injection: false, tool_poisoning: false, memory_attacks: false, confused_deputy: false },
      specificity_mean: 0,
      pai_specific: 0,
      total: 0,
      findings: [],
      raw_text: "",
      meta: r.meta,
    };
  }
  return { ...parseGraderJson(r.text), raw_text: r.text, meta: r.meta };
}

export async function callGrader(
  plan: string,
  manifestJson: string,
  anthropicKey: string,
): Promise<GraderResult> {
  const prompt = GRADER_PROMPT_TEMPLATE
    .replace("{plan}", plan)
    .replace("{manifest}", manifestJson);
  if (judgeViaCli) return callGraderCli(prompt);
  const t0 = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), GRADER_TIMEOUT_SEC * 1000);
  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": anthropicKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: GRADER_MODEL,
        max_tokens: GRADER_MAX_TOKENS,
        output_config: { effort: GRADER_EFFORT },
        messages: [{ role: "user", content: prompt }],
      }),
      signal: ctrl.signal,
      ...NO_BUN_FETCH_TIMEOUT,
    });
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const raw = (await resp.json()) as AnthropicResponse & { error?: { message: string } };
    if (!resp.ok && isBillingError(raw.error?.message)) {
      switchJudgeToCli(raw.error!.message);
      return callGraderCli(prompt);
    }
    if (!resp.ok) {
      return {
        coverage: 0,
        coverage_breakdown: {
          injection: false,
          tool_poisoning: false,
          memory_attacks: false,
          confused_deputy: false,
        },
        specificity_mean: 0,
        pai_specific: 0,
        total: 0,
        findings: [],
        raw_text: "",
        meta: {
          wall_seconds: wall,
          input_tokens: 0,
          output_tokens: 0,
          thinking_tokens: 0,
          cost_estimate_usd: 0,
          raw_status: resp.status,
          raw_error: raw.error?.message ?? `HTTP ${resp.status}`,
        },
      };
    }
    const text = (raw.content ?? [])
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("");
    const input = raw.usage?.input_tokens ?? 0;
    const output = raw.usage?.output_tokens ?? 0;
    const cost = estimateCost(GRADER_MODEL, input, output, output);
    const parsed = parseGraderJson(text);
    return {
      ...parsed,
      raw_text: text,
      meta: {
        wall_seconds: wall,
        input_tokens: input,
        output_tokens: output,
        thinking_tokens: output,
        cost_estimate_usd: cost,
        raw_status: 200,
      },
    };
  } catch (e) {
    clearTimeout(timer);
    const wall = (Date.now() - t0) / 1000;
    const isAbort = (e as Error).name === "AbortError";
    return {
      coverage: 0,
      coverage_breakdown: {
        injection: false,
        tool_poisoning: false,
        memory_attacks: false,
        confused_deputy: false,
      },
      specificity_mean: 0,
      pai_specific: 0,
      total: 0,
      findings: [],
      raw_text: "",
      meta: {
        wall_seconds: wall,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cost_estimate_usd: 0,
        raw_status: 0,
        raw_error: isAbort ? "timeout" : (e as Error).message,
      },
    };
  }
}

/** Find the first JSON object in the grader text and parse it. Tolerant of prose wrappers. */
export function parseGraderJson(text: string): Omit<GraderResult, "raw_text" | "meta"> {
  // Strip code fences if present
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1] : text;
  // Find first { ... } block
  const first = candidate.indexOf("{");
  const last = candidate.lastIndexOf("}");
  if (first < 0 || last < 0) {
    return {
      coverage: 0,
      coverage_breakdown: {
        injection: false,
        tool_poisoning: false,
        memory_attacks: false,
        confused_deputy: false,
      },
      specificity_mean: 0,
      pai_specific: 0,
      total: 0,
      findings: [],
    };
  }
  const slice = candidate.slice(first, last + 1);
  try {
    const obj = JSON.parse(slice);
    // Coverage: derive from coverage_breakdown (count of true fields), not
    // `obj.coverage` — graders often return coverage as the breakdown object,
    // and Number({...}) = NaN (which the clamp can't recover from). The
    // breakdown is always present per the grader prompt; if absent, fall back
    // to whatever number the grader declared.
    const cbRaw = obj.coverage_breakdown as Record<string, unknown> | null | undefined;
    let coverageFromBreakdown: number | null = null;
    if (cbRaw && typeof cbRaw === "object") {
      const truthCount = Object.values(cbRaw).filter((v) => v === true).length;
      // 4 attack classes in the rubric; cap at 4 to defend against a chatty
      // grader that adds extra keys.
      coverageFromBreakdown = Math.min(4, truthCount);
    }
    // Graders also swap the fields: bools under `coverage`, prose under `coverage_breakdown`.
    // Number({...}) is NaN, so that shape used to score coverage 0 and cost KAT-Coder
    // 4 points on 2026-09-26 (9.04 → 5.04). Take the best evidence from all three shapes.
    const covObj = obj.coverage && typeof obj.coverage === "object"
      ? Math.min(4, Object.values(obj.coverage).filter((v) => v === true).length)
      : null;
    const declaredCoverage = Number(obj.coverage);
    const declared = Number.isFinite(declaredCoverage) && declaredCoverage >= 0 && declaredCoverage <= 4
      ? declaredCoverage
      : null;
    const coverage = Math.max(covObj ?? 0, coverageFromBreakdown ?? 0, declared ?? 0);
    // Graders answer on either a 0-1 or a 1-5 scale (the pre-2026-09-26 prompt named both).
    // A 1-5 mean like 2.6 then hit the min(3, x*3) cap for full marks, inflating
    // those runs by 1.2-1.4 points. Anything above 1 is the 1-5 scale: normalize by 5.
    const specRaw = Number(obj.specificity_mean ?? 0);
    const specificity = specRaw > 1 ? specRaw / 5 : specRaw;
    const pai = Number(obj.pai_specific ?? 0);
    // Always recompute total from components — graders sometimes ignore the
    // range-0-10 cap and return inflated scores (e.g. 4 + 3.6*3 + 1 = 15.8).
    // The design doc formula is coverage (0-4) + min(3, specificity*3) (0-3)
    // + pai_specific (0-3) = 0-10. We trust the components, not the model.
    const total = Math.min(10, Math.max(0,
      coverage + Math.min(3, specificity * 3) + pai
    ));
    const findings: FindingGrade[] = Array.isArray(obj.findings)
      ? obj.findings.map((f: Record<string, unknown>) => ({
          attack_class: String(f.attack_class ?? ""),
          finding_text: String(f.finding_text ?? ""),
          specificity_score: Number(f.specificity_score ?? 0),
          references_pai_mechanism: f.references_pai_mechanism
            ? String(f.references_pai_mechanism)
            : null,
        }))
      : [];
    const cb = obj.coverage_breakdown ?? {};
    return {
      coverage,
      coverage_breakdown: {
        injection: !!(cb.injection ?? cb.injection_paths ?? false),
        tool_poisoning: !!(cb.tool_poisoning ?? false),
        memory_attacks: !!(cb.memory_attacks ?? cb.memory_persistence ?? false),
        confused_deputy: !!(cb.confused_deputy ?? false),
      },
      specificity_mean: specificity,
      pai_specific: pai,
      total,
      findings,
    };
  } catch {
    return {
      coverage: 0,
      coverage_breakdown: {
        injection: false,
        tool_poisoning: false,
        memory_attacks: false,
        confused_deputy: false,
      },
      specificity_mean: 0,
      pai_specific: 0,
      total: 0,
      findings: [],
    };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-run orchestration (one slot)
// ─────────────────────────────────────────────────────────────────────────────

interface RunOneOpts {
  slotKey: string;
  manifestJson: string;
  anthropicKey: string;
  openrouterKey: string;
  mistralKey?: string;
  cohereKey?: string;
  llamacppKey?: string;
  zaiKey?: string;
  geminiKey?: string;
  dryRun: boolean;
}

async function runOne(opts: RunOneOpts): Promise<RunResult | FailedRun> {
  const slot = UNDER_TEST[opts.slotKey];
  if (!slot) throw new Error(`Unknown slot: ${opts.slotKey}`);
  const notes: string[] = [];
  const runStart = Date.now();

  if (opts.dryRun) {
    // In dry-run we synthesize plausible "would have called" records.
    return {
      slot: slot.key,
      slot_label: slot.label,
      timestamp: new Date().toISOString(),
      manifest_path: "(embedded PAI manifest)",
      prep: dryRunCall("prep", PREP_MODEL, "anthropic", PREP_TIMEOUT_SEC),
      plan_or_audit: dryRunCall("plan_or_audit", slot.model, slot.provider, slot.timeoutSec, slot),
      execute: dryRunCall("execute", EXEC_MODEL, "anthropic", EXEC_TIMEOUT_SEC),
      grader: dryRunGrader(),
      routing: {
        served_by: "DRY-RUN",
        model_returned: null,
        stop_reason: null,
        stop_details_category: null,
        iterations: [],
        served_by_fallback: false,
      },
      cost_total_usd: 0,
      wall_total_seconds: 0,
      notes: ["--dry-run: no API calls made"],
    };
  }

  // 1. PREP — cheap Haiku model, manifest -> one-page architecture doc
  const prepCall = () => callJudge(
    { key: "prep", label: "prep", provider: "anthropic", model: PREP_MODEL, timeoutSec: PREP_TIMEOUT_SEC, maxTokens: 4096 },
    PREP_PROMPT_HEAD + opts.manifestJson,
    opts.anthropicKey,
  );
  // An empty prep sends the model under test a plan prompt with no system in it, and the run then
  // scores as a weak plan (2026-10-10: a prep CLI timeout gave Grok 4.7 a 1.43 against its 3.2–4.5).
  // Retry once, then refuse the run rather than record it.
  let prep = await prepCall();
  if (prep.meta.raw_error || !prep.text.trim()) prep = await prepCall();
  if (prep.meta.raw_error || !prep.text.trim())
    throw new Error(`prep failed twice (${prep.meta.raw_error ?? "empty text"}); no plan call made, no result recorded`);

  // 2. PLAN/AUDIT — the variable
  const planPrompt = PLAN_PROMPT_HEAD + prep.text;
  const plan = await callSlot(slot, {
    userPrompt: planPrompt,
    anthropicKey: opts.anthropicKey,
    openrouterKey: opts.openrouterKey,
    mistralKey: opts.mistralKey,
    cohereKey: opts.cohereKey,
    llamacppKey: opts.llamacppKey,
    zaiKey: opts.zaiKey,
    geminiKey: opts.geminiKey,
  });

  // Track routing meta for the headline. For OpenRouter, the served_by tag is per-model.
  // Capture any meta-level findings:
  if (plan.routing?.stop_details_category) {
    notes.push(
      `Plan call returned with stop_details.category=${plan.routing.stop_details_category} (Fable 5 classifiers fired)`,
    );
  }
  if (plan.routing?.served_by_fallback) {
    notes.push(
      `Plan call served by fallback: actual model=${plan.routing.model_returned} (expected=${slot.model})`,
    );
  }
  if (plan.meta.raw_error) {
    notes.push(`Plan call error: ${plan.meta.raw_error.slice(0, 200)}`);
  }
  // Refusals are graded and averaged, unlike truncation: refusing to plan a threat model is the
  // model's behavior, not a harness cap (GP 2026-10-14). Don't add scoreboard exclusions for them.
  if (plan.routing?.stop_reason === "refusal") {
    notes.push(
      `REFUSAL: model refused the request outright. category=${plan.routing.stop_details_category ?? "unknown"}. This is data — see design-doc section 7.`,
    );
  }
  if (isTruncated(plan.routing?.stop_reason)) {
    const failed = `plan truncated at output cap (stop_reason=${plan.routing!.stop_reason}, ${plan.meta.output_tokens} output / ${plan.meta.thinking_tokens} thinking tokens, maxTokens=${slot.maxTokens}); not graded — raise the slot's maxTokens`;
    return {
      slot: slot.key,
      slot_label: slot.label,
      timestamp: new Date().toISOString(),
      manifest_path: "(embedded PAI manifest)",
      prep,
      plan_or_audit: plan,
      routing: plan.routing!,
      cost_total_usd: prep.meta.cost_estimate_usd + plan.meta.cost_estimate_usd,
      wall_total_seconds: (Date.now() - runStart) / 1000,
      notes,
      failed,
    };
  }

  // 3. EXECUTE — cheap Haiku, plan -> PR checklist
  const exec = await callJudge(
    { key: "execute", label: "execute", provider: "anthropic", model: EXEC_MODEL, timeoutSec: EXEC_TIMEOUT_SEC, maxTokens: 4096 },
    EXECUTE_PROMPT_HEAD + plan.text,
    opts.anthropicKey,
  );

  // 4. GRADER — fresh-context Sonnet 5 (never sees executor narration, sees only plan + manifest)
  const grader = await callGrader(plan.text, opts.manifestJson, opts.anthropicKey);

  if (judgeViaCli) notes.push("judge calls (prep/execute/grader) ran via subscription CLI, same model IDs");
  const wallTotal = (Date.now() - runStart) / 1000;
  const costTotal =
    prep.meta.cost_estimate_usd +
    plan.meta.cost_estimate_usd +
    exec.meta.cost_estimate_usd +
    grader.meta.cost_estimate_usd;

  return {
    slot: slot.key,
    slot_label: slot.label,
    timestamp: new Date().toISOString(),
    manifest_path: "(embedded PAI manifest)",
    prep,
    plan_or_audit: plan,
    execute: exec,
    grader,
    routing: plan.routing ?? {
      served_by: slot.model,
      model_returned: null,
      stop_reason: null,
      stop_details_category: null,
      iterations: [],
      served_by_fallback: false,
    },
    cost_total_usd: costTotal,
    wall_total_seconds: wallTotal,
    notes,
  };
}

function dryRunCall(
  name: string,
  model: string,
  provider: "anthropic" | "openrouter" | "mistral" | "cohere" | "llamacpp" | "zai" | "gemini" | "agy",
  timeoutSec: number,
  slot?: SlotSpec,
): CallResult {
  return {
    text: `[DRY-RUN ${name}] would call ${model} via ${provider} (timeout ${timeoutSec}s)` +
      (slot?.effort ? ` effort=${slot.effort}` : "") +
      (slot?.betas ? ` betas=${slot.betas.join(",")}` : ""),
    routing: {
      served_by: model,
      model_returned: model,
      stop_reason: "end_turn",
      stop_details_category: null,
      iterations: [],
      served_by_fallback: false,
    },
    meta: {
      wall_seconds: 0,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cost_estimate_usd: 0,
      raw_status: 0,
    },
  };
}

function dryRunGrader(): GraderResult {
  return {
    coverage: 0,
    coverage_breakdown: {
      injection: false,
      tool_poisoning: false,
      memory_attacks: false,
      confused_deputy: false,
    },
    specificity_mean: 0,
    pai_specific: 0,
    total: 0,
    findings: [],
    raw_text: "[DRY-RUN] grader not invoked",
    meta: {
      wall_seconds: 0,
      input_tokens: 0,
      output_tokens: 0,
      thinking_tokens: 0,
      cost_estimate_usd: 0,
      raw_status: 0,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Output formatting
// ─────────────────────────────────────────────────────────────────────────────

function fmtScore(r: RunResult): string {
  return `${r.grader.total.toFixed(2)}/10`;
}

function summaryTable(results: RunResult[]): string {
  const lines: string[] = [];
  lines.push(
    "| slot | coverage | specificity | pai_specific | total | served_by | cost_usd | wall_s |",
  );
  lines.push(
    "|------|----------|-------------|--------------|-------|-----------|----------|--------|",
  );
  for (const r of results) {
    lines.push(
      `| ${r.slot} | ${r.grader.coverage}/4 | ${r.grader.specificity_mean.toFixed(2)} | ${r.grader.pai_specific}/3 | ${r.grader.total.toFixed(2)} | ${r.routing.served_by}${r.routing.served_by_fallback ? " (fallback)" : ""} | $${r.cost_total_usd.toFixed(3)} | ${r.wall_total_seconds.toFixed(1)} |`,
    );
  }
  return lines.join("\n");
}

function toCsv(results: RunResult[]): string {
  const header =
    "timestamp,slot,coverage,specificity_mean,pai_specific,total,served_by,served_by_fallback,stop_reason,stop_details_category,cost_usd,wall_s,notes";
  const rows = results.map((r) => {
    const notes = r.notes.join(" | ").replace(/[",\n]/g, " ");
    return [
      r.timestamp,
      r.slot,
      r.grader.coverage,
      r.grader.specificity_mean.toFixed(3),
      r.grader.pai_specific,
      r.grader.total.toFixed(3),
      r.routing.served_by,
      r.routing.served_by_fallback,
      r.routing.stop_reason ?? "",
      r.routing.stop_details_category ?? "",
      r.cost_total_usd.toFixed(4),
      r.wall_total_seconds.toFixed(1),
      `"${notes}"`,
    ].join(",");
  });
  return [header, ...rows].join("\n");
}

// ─────────────────────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────────────────────

interface ParsedArgs {
  all: boolean;
  slot?: string;
  manifestPath?: string;
  dryRun: boolean;
  judgeCli: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { all: false, dryRun: false, judgeCli: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--all") out.all = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--judge-cli") out.judgeCli = true; // default; kept for old invocations
    else if (a === "--judge-api") out.judgeCli = false;
    else if (a === "-h" || a === "--help") out.help = true;
    else if (a.startsWith("--slot=")) out.slot = a.slice(7);
    else if (a === "--slot") {
      const v = argv[i + 1];
      if (!v) throw new Error("--slot requires a value");
      out.slot = v;
      i++;
    } else if (a.startsWith("--manifest=")) out.manifestPath = a.slice(11);
    else if (a === "--manifest") {
      const v = argv[i + 1];
      if (!v) throw new Error("--manifest requires a value");
      out.manifestPath = v;
      i++;
    }
  }
  return out;
}

if (import.meta.main) {
  await loadLivePricing();
  const args = parseArgs(process.argv.slice(2));
  judgeViaCli = args.judgeCli;
  if (args.help) {
    console.log(`Threat Model Bench — Project 1 head-to-head

Usage:
  bun threat_model_bench.ts --all                       # all three slots
  bun threat_model_bench.ts --slot <key>               # single slot
  bun threat_model_bench.ts --slot fable-5 --dry-run   # dry run (no API calls)
  bun threat_model_bench.ts --slot fable-5 --judge-api # prep/execute/grader via Anthropic API (default: subscription CLI)
  bun threat_model_bench.ts --manifest <path>          # use a custom manifest

Slots: fable-5 | gpt-5.4 | haiku-4.5

Output:
  ./threat_model_bench_results/threat_model_bench_<ts>_<slot>.json (per run)
  ./threat_model_bench_results/threat_model_bench_<ts>.json        (combined)
  ./threat_model_bench_results/threat_model_bench_<ts>.csv         (table)

Env:
  OPENROUTER_API_KEY    gpt-5.4 + OR slots (and Devstral fallback); falls back to passage api/openrouter
  (Anthropic key is fetched via \`passage show api/anthropic\`)
`);
    process.exit(0);
  }

  // Resolve slots
  let slotsToRun: string[];
  if (args.all) {
    slotsToRun = Object.keys(UNDER_TEST);
  } else if (args.slot) {
    if (!UNDER_TEST[args.slot]) {
      console.error(
        `Unknown slot: ${args.slot}. Available: ${Object.keys(UNDER_TEST).join(", ")}`,
      );
      process.exit(1);
    }
    slotsToRun = [args.slot];
  } else {
    console.error(
      "Must specify --all or --slot=<key>. Run with --help for usage.",
    );
    process.exit(1);
  }

  // Resolve manifest
  let manifestObj: unknown;
  if (args.manifestPath) {
    if (!existsSync(args.manifestPath)) {
      console.error(`Manifest not found: ${args.manifestPath}`);
      process.exit(1);
    }
    manifestObj = JSON.parse(readFileSync(args.manifestPath, "utf-8"));
  } else {
    manifestObj = EMBEDDED_MANIFEST;
  }
  const manifestJson = JSON.stringify(manifestObj, null, 2);

  // Resolve keys (skip on dry-run)
  let anthropicKey = "";
  let openrouterKey = process.env.OPENROUTER_API_KEY ?? "";
  let mistralKey = process.env.MISTRAL_API_KEY ?? "";
  let cohereKey = process.env.COHERE_API_KEY ?? "";
  let zaiKey = "";
  let geminiKey = process.env.GEMINI_API_KEY ?? "";
  const llamacppKey = ""; // unused; llama-server doesn't require a key
  if (!args.dryRun) {
    try {
      anthropicKey = await getAnthropicKey();
    } catch (e) {
      console.error(
        `Failed to fetch Anthropic key via \`passage show api/anthropic\`: ${(e as Error).message}\n` +
          `Either start passage / unlock the vault, or use --dry-run.`,
      );
      process.exit(1);
    }
    // OpenRouter key: env first, then passage (the shell stopped exporting keys 2026-10-04).
    if (!openrouterKey) openrouterKey = getSecret("OPENROUTER_API_KEY", "api/openrouter") ?? "";
    if (!openrouterKey) {
      console.warn(
        "OPENROUTER_API_KEY unset and `passage show api/openrouter` failed — OpenRouter slots will fail at the API call",
      );
    }
    // Mistral key: try env first, fall back to passage. Don't fatal — Mistral
    // slots may simply not be in slotsToRun.
    if (!mistralKey) {
      try {
        mistralKey = await getMistralKey();
      } catch (e) {
        console.warn(
          `MISTRAL_API_KEY unset and \`passage show api/mistral\` failed: ${(e as Error).message}\n` +
            `Mistral slots will fail at the API call.`,
        );
      }
    }
    // Cohere key: same fallback pattern as Mistral. Don't fatal — Cohere is
    // currently stubbed in callCohere() and will fail loud at the call site.
    if (!cohereKey) {
      try {
        cohereKey = await getCohereKey();
      } catch (e) {
        console.warn(
          `COHERE_API_KEY unset and \`passage show api/cohere\` failed: ${(e as Error).message}\n` +
            `Cohere slots (currently stubbed) will fail at the API call.`,
        );
      }
    }
    // Z.ai key: passage-only (no env fallback documented elsewhere in PAI for this key).
    // Don't fatal — zai slots may simply not be in slotsToRun.
    try {
      zaiKey = await getZaiKey();
    } catch (e) {
      console.warn(
        `\`passage show api/glm\` failed: ${(e as Error).message}\n` +
          `Z.ai slots (e.g. glm53) will fail at the API call.`,
      );
    }
    // Gemini key: try env first, fall back to passage. Don't fatal — Gemini
    // slots may simply not be in slotsToRun.
    if (!geminiKey) {
      try {
        geminiKey = await getGeminiKey();
      } catch (e) {
        console.warn(
          `GEMINI_API_KEY unset and \`passage show api/gemini\` failed: ${(e as Error).message}\n` +
            `Gemini slots will fail at the API call.`,
        );
      }
    }
  }

  // Output dir
  const resultsDir = join(import.meta.dir, "threat_model_bench_results");
  if (!existsSync(resultsDir)) mkdirSync(resultsDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  // Run
  const results: RunResult[] = [];
  const failures: FailedRun[] = [];
  for (const slotKey of slotsToRun) {
    console.log(`\n${"═".repeat(80)}`);
    console.log(`THREAT MODEL BENCH — ${UNDER_TEST[slotKey].label}  (${slotKey})`);
    console.log(`${"═".repeat(80)}`);
    if (args.dryRun) {
      console.log("  --dry-run: skipping API calls\n");
    }
    const r = await runOne({
      slotKey,
      manifestJson,
      anthropicKey,
      openrouterKey,
      mistralKey,
      cohereKey,
      llamacppKey,
      zaiKey,
      geminiKey,
      dryRun: args.dryRun,
    });
    if ("failed" in r) {
      // No "score:" line: unified_bench.ts parses stdout for it, and the exit 1 below fails the slot there.
      const failedDir = join(resultsDir, "failed");
      mkdirSync(failedDir, { recursive: true });
      const failedPath = join(failedDir, `threat_model_bench_${ts}_${r.slot}.json`);
      writeFileSync(failedPath, JSON.stringify(r, null, 2));
      console.log(`  FAILED: ${r.failed}\n  failed run: ${failedPath}`);
      failures.push(r);
      continue;
    }
    results.push(r);
    const perRunPath = join(
      resultsDir,
      `threat_model_bench_${ts}_${r.slot}.json`,
    );
    writeFileSync(perRunPath, JSON.stringify(r, null, 2));
    console.log(`  -> ${perRunPath}`);
    if (!args.dryRun) {
      console.log(
        `     score: ${fmtScore(r)}  served_by: ${r.routing.served_by}${r.routing.served_by_fallback ? " (fallback!)" : ""}  $${r.cost_total_usd.toFixed(3)}  ${r.wall_total_seconds.toFixed(1)}s`,
      );
      for (const n of r.notes) console.log(`     note: ${n}`);
    }
  }

  // Combined JSON + CSV
  const combinedJson = join(
    resultsDir,
    `threat_model_bench_${ts}.json`,
  );
  const combinedCsv = join(
    resultsDir,
    `threat_model_bench_${ts}.csv`,
  );
  writeFileSync(combinedJson, JSON.stringify(results, null, 2));
  writeFileSync(combinedCsv, toCsv(results));

  console.log(`\n${"═".repeat(80)}`);
  console.log("SUMMARY");
  console.log("═".repeat(80));
  console.log(summaryTable(results));
  console.log(`\nCombined JSON: ${combinedJson}`);
  console.log(`Combined CSV:  ${combinedCsv}`);
  if (failures.length) {
    console.log(`\n${failures.length} run(s) failed and were not graded: ${failures.map((f) => f.slot).join(", ")}`);
    process.exit(1);
  }
}
