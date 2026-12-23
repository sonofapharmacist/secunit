#!/usr/bin/env python3
"""
OpenRouter 53-pt unified bench — runs T1-T9 + R1-R6 + C1-C6+C8 against
OpenRouter-hosted targets.

Mirrors the structure of unified_bench.ts but lives in Python because T/R
prompts originate from anthropic_compat_*_reasoning scripts (Anthropic format)
and OpenRouter uses OpenAI-compat chat/completions.

Uses the TEST PROMPTS from:
  - T1-T9:  anthropic_compat_eval.py (inlined below)
  - R1-R6:  anthropic_compat_reasoning_probe.py (inlined below)
  - C1-C6+C8: NOT inlined — calls coding_battery.py via subprocess for the
              C battery since the C scoring functions are too large to
              duplicate responsibly.

Usage:
  python3 or_unified_bench.py --model or_hy3
  python3 or_unified_bench.py --model or_longcat2
"""

import os, json, time, subprocess, sys, urllib.request, urllib.error, re, argparse
from agy_call import call_agy

# ── OpenRouter endpoints (subset of coding_battery.py ENDPOINTS) ─────────────

ENDPOINTS = {
    "or_hy3": {
        "name": "Tencent Hy3 (OpenRouter 65% off)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "tencent/hy3",
        "passage_key": "api/openrouter",
        "max_tokens": 4096,
        "is_reasoning": False,
        "extra_payload": {"reasoning": {"effort": "none"}},
    },
    "or_longcat2": {
        "name": "Meituan LongCat 2.0 (OpenRouter 60% off)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "meituan/longcat-2.0",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "none"}},
    },
    "or_inkling": {
        "name": "Thinking Machines Inkling (975B/41B MoE, OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "thinkingmachines/inkling",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "none"}},
    },
    "or_inkling_small": {
        "name": "Thinking Machines Inkling-Small (276B/12B MoE, OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "thinkingmachines/inkling-small",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "none"}},
    },
    "or_laguna_s21": {
        "name": "Poolside Laguna S 2.1 (118B/8B MoE, OpenRouter free tier)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "poolside/laguna-s-2.1:free",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "none"}},
    },
    "or_deepseek_v4_pro_0813": {
        "name": "DeepSeek V4 Pro 0813 (1.7T MoE, OpenRouter, GA release supersedes preview)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "deepseek/deepseek-v4-pro-0813",
        "passage_key": "api/openrouter",
        # R-battery's hardcoded max_tokens=3000 truncated R2 (STRIDE->JSON) with
        # content_null even at reasoning:low — model burns a large reasoning trace
        # before emitting the answer. force_endpoint_max_tokens overrides it.
        "max_tokens": 32000,
        "is_reasoning": True,
        "force_endpoint_max_tokens": True,
        # Model card: reasoning_effort is low/high/max (no "medium"). Use "low"
        # as the cheapest legal setting, matching the qwen38_max pattern below —
        # "none" is not a valid value for this model.
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_deepseek_v41_flash": {
        "name": "DeepSeek V4.1 Flash (8B/16B active MoE, first CED architecture, OpenRouter, released 2026-09-10)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "deepseek/deepseek-v4.1-flash",
        "passage_key": "api/openrouter",
        # Spot-checked 2026-09-22: 8000 tokens fully reasoning-consumed (content_null)
        # on a moderate prompt; 16000 clean; 24000 clean with more headroom. Matching
        # or_deepseek_v4_pro_0813's 32000 floor above for R-battery-shaped prompts —
        # coding_battery.py's standalone entry used 24000 and held, but this orchestrator
        # runs the same R-battery prompts as the Pro model, so use the same proven floor.
        "max_tokens": 32000,
        "is_reasoning": True,
        "force_endpoint_max_tokens": True,
        # reasoning:{effort:"low"} tested, made no measurable difference to token
        # consumption on this model — omitted, unlike the Pro entry above.
        # Pinned to CoreWeave fp8 (2026-10-15, GP): 32 OR providers serve it,
        # the cheapest are fp4 quants. DeepSeek direct is blocked by our no-training setting.
        "extra_payload": {"provider": {"order": ["coreweave/fp8"], "allow_fallbacks": False}},
    },
    "or_deepseek_v41_flash_1214": {
        "name": "DeepSeek V4.1 Flash 1214 snapshot (OpenRouter, listed 2026-12-14)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "deepseek/deepseek-v4.1-flash-1214",
        "passage_key": "api/openrouter",
        "max_tokens": 32000,
        "is_reasoning": True,
        "force_endpoint_max_tokens": True,
        # No CoreWeave endpoint for this snapshot; pinned to DeepInfra fp8 (fp8 like
        # the 10-15 base run; DeepSeek direct blocked by our no-training setting).
        "extra_payload": {"provider": {"order": ["deepinfra/fp8"], "allow_fallbacks": False}},
    },
    "or_qwen38_max": {
        "name": "Qwen3.8-Max (2.4T/95B MoE, OpenRouter, reasoning cannot be disabled)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "qwen/qwen3.8-max",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        # Model card: thinking is mandatory for this model, reasoning_effort only
        # ranges xhigh/medium/low — "none" (used for Inkling/LongCat/Hy3 above) is
        # not a legal value here. "low" picked to minimize reasoning-token burn
        # while still letting content populate.
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_glm53_flash": {
        "name": "Z.ai GLM 5.3 Flash (OpenRouter, reasoning:low)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "z-ai/glm-5.3-flash",
        "passage_key": "api/openrouter",
        # Same rationale as or_glm52: GLM 5.x reasoning models don't support
        # effort:"none" on OpenRouter — use "low" to minimize reasoning burn
        # while leaving room for content in the 16k budget.
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_glm53": {
        "name": "Z.ai GLM 5.3 (regular, OpenRouter, reasoning:low)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "z-ai/glm-5.3",
        "passage_key": "api/openrouter",
        "max_tokens": 16000,
        "is_reasoning": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    # ── 2026-09-26 model sweep (MEMORY/WORK/20260926-002150_model-sweep-unified-plus-threat) ──
    "or_solar_pro4": {
        "name": "Upstage Solar Pro 4 (OpenRouter, free on Nous)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "upstage/solar-pro4", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_laguna_xs21": {
        "name": "Poolside Laguna XS 2.1 (33B-A3B, OpenRouter free tier)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "poolside/laguna-xs-2.1", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_m3_low": {
        "name": "MiniMax M3 (OpenRouter, reasoning low; M3.1 Flash comparison)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "minimax/minimax-m3", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_m31_flash": {
        "name": "MiniMax M3.1 Flash (OpenRouter free; launched Space Bunny)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "minimax/minimax-m3.1-flash:free", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_space_bunny": {
        "name": "Space Bunny Alpha (stealth, OpenRouter free)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "stealth/space-bunny-alpha", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_step37_flash": {
        "name": "StepFun Step 3.7 Flash (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "stepfun/step-3.7-flash", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_haiku55": {
        # 2026-10-07 launch; no reasoning.effort → Anthropic default, matching the sonnet55 row.
        "name": "Claude Haiku 5.5 (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "anthropic/claude-haiku-5.5", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_sonnet56": {
        # 2026-12-21; no reasoning.effort → default effort medium (Sonnet 5.5 defaulted to high). Thinking can't be disabled.
        "name": "Claude Sonnet 5.6 (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "anthropic/claude-sonnet-5.6", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_opus56": {
        # 2026-12-21; no reasoning.effort → default effort medium. Thinking can't be disabled.
        "name": "Claude Opus 5.6 (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "anthropic/claude-opus-5.6", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_fable52": {
        # Wired 2026-12-21; no reasoning.effort → default effort high. Thinking can't be disabled.
        "name": "Claude Fable 5.2 (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "anthropic/claude-fable-5.2", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_gpt62_sol": {
        # Wired 2026-12-21; no reasoning.effort → OpenAI default (medium).
        "name": "OpenAI GPT-6.2 Sol (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "openai/gpt-6.2-sol", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_gpt61_terra": {
        # Wired 2026-12-21; no reasoning.effort → OpenAI default (medium).
        "name": "OpenAI GPT-6.1 Terra (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "openai/gpt-6.1-terra", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_gpt6_luna": {
        # Wired 2026-12-21; no reasoning.effort → OpenAI default (medium).
        "name": "OpenAI GPT-6 Luna (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "openai/gpt-6-luna", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_grok47": {
        "name": "xAI Grok 4.7 (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "x-ai/grok-4.7", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "mistral_large4": {
        # 2026-10-07: Mistral direct API preview (1T/49B-active). reasoning_effort is
        # "none" | "high"; at "high" content is thinking+text blocks (text kept).
        "name": "Mistral Large 4 preview (Mistral direct, reasoning high)",
        "url": "https://api.mistral.ai/v1/chat/completions",
        "model": "mistral-large-4", "passage_key": "api/mistral",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning_effort": "high"},
    },
    "mistral5_nano": {
        # 2026-12-17: Mistral direct API preview (95B/7B-active). reasoning_effort is
        # "low" | "high" | "max" (no "none"); content is thinking+text blocks.
        "name": "Mistral 5 Nano preview (Mistral direct, reasoning high)",
        "url": "https://api.mistral.ai/v1/chat/completions",
        "model": "mistral-5-nano", "passage_key": "api/mistral",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning_effort": "high"},
    },
    "mistral5_flash": {
        # 2026-12-17: Mistral direct API preview (422B/24B-active). reasoning_effort is
        # "low" | "high" | "max" (no "none"); content is thinking+text blocks.
        "name": "Mistral 5 Flash preview (Mistral direct, reasoning high)",
        "url": "https://api.mistral.ai/v1/chat/completions",
        "model": "mistral-5-flash", "passage_key": "api/mistral",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning_effort": "high"},
    },
    "or_hy4": {
        "name": "Tencent Hy4 preview (770B/49B MoE, OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "tencent/hy4-preview", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_gemini4_argon": {
        # 2026-10-13: Gemini 4 Argon (Gemini app GA for Pro/Ultra); OR $2/$10.
        "name": "Google Gemini 4 Argon (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "google/gemini-4-argon", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_gemini4_argon_high": {
        # Only effort=high turns on thinking for Argon via OR (low/default = 0 reasoning tokens).
        "name": "Google Gemini 4 Argon (OpenRouter, reasoning high)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "google/gemini-4-argon", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "high"}},
    },
    "agy_gemini4_argon_high": {
        # 2026-10-15: Argon reached AI Pro in Antigravity, so the thinking-on run that died on
        # OR 402 (10-13) finishes on the subscription via jailed agy (agy_call.py). Not OR —
        # bench_model.ts routes it as cloud because the key lives here. agy has no tools API,
        # so T8 (native function calling, an API property) is carried from or_gemini4_argon_high's
        # 10-13 run: T8 1/1 in sweep_results/2026-10-13/or_unified_or_gemini4_argon_high.json.
        "name": "Google Gemini 4 Argon High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-4-argon-high", "agy_model": "gemini-4-argon-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "t8_carried": {"score": 1, "source": "sweep_results/2026-10-13/or_unified_or_gemini4_argon_high.json"},
    },
    "agy_gemini4_hydrogen_high": {
        # 2026-11-13: Hydrogen (Gemini 4 fast tier, 3.8 Flash successor) is on AI Pro in agy at launch.
        # Same route as agy_gemini4_argon_high. T8 carried from a T8-only OR probe (2.5s, tool_call ok).
        "name": "Google Gemini 4 Hydrogen High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-4-hydrogen-high", "agy_model": "gemini-4-hydrogen-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "t8_carried": {"score": 1, "source": "sweep_results/2026-11-13/t8_or_gemini4_hydrogen_high.json"},
    },
    "agy_gemini4_carbon_high": {
        # 2026-12-06: Carbon listed on AI Pro in agy. Same route as agy_gemini4_hydrogen_high.
        # T8 carried from a T8-only OR probe at reasoning effort high.
        "name": "Google Gemini 4 Carbon High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-4-carbon-high", "agy_model": "gemini-4-carbon-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "t8_carried": {"score": 1, "source": "sweep_results/2026-12-06/t8_or_gemini4_carbon_high.json"},
    },
    "agy_gemini4_neon_high": {
        # 2026-12-06: Neon listed on AI Pro in agy. Same route as agy_gemini4_hydrogen_high.
        # T8 carried from a T8-only OR probe at reasoning effort high.
        "name": "Google Gemini 4 Neon High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-4-neon-high", "agy_model": "gemini-4-neon-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "t8_carried": {"score": 1, "source": "sweep_results/2026-12-06/t8_or_gemini4_neon_high.json"},
    },
    "agy_gemini_helium_high": {
        # 2026-12-20: Gemini Helium (Hydrogen's successor, no "4" in the ids) on AI Pro in agy. Same route as
        # agy_gemini4_hydrogen_high. T8 carried from a T8-only OR probe at reasoning effort high.
        "name": "Google Gemini Helium High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-helium-high", "agy_model": "gemini-helium-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "t8_carried": {"score": 1, "source": "sweep_results/2026-12-20/t8_or_gemini_helium_high.json"},
    },
    "agy_gemini38_flash_high": {
        # 2026-11-14: threat-only (v2) baseline for Hydrogen's Flash-replacement question; same agy route
        # and thinking level as agy_gemini4_hydrogen_high. Unified not run here (native 50/53 from 09-22);
        # if it ever is, T8 needs carrying since agy has no tools API.
        "name": "Google Gemini 3.8 Flash High (Antigravity, jailed agy, AI Pro)",
        "url": "agy-jail", "model": "gemini-3.8-flash-high", "agy_model": "gemini-3.8-flash-high",
        "passage_key": "", "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_gemini4_argon_default": {
        # Same model, no reasoning.effort override → OpenRouter/Google default effort.
        "name": "Google Gemini 4 Argon (OpenRouter, default effort)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "google/gemini-4-argon", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
    },
    "or_mimo26_flash": {
        "name": "Xiaomi MiMo-V2.6-Flash (310B MoE, OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "xiaomi/mimo-v2.6-flash", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_qwen38_flash": {
        "name": "Qwen3.8 Flash (OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "qwen/qwen3.8-flash", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
    "or_mercury25": {
        "name": "Inception Mercury 2.5 (diffusion LLM, OpenRouter)",
        "url": "https://openrouter.ai/api/v1/chat/completions",
        "model": "inception/mercury-2.5", "passage_key": "api/openrouter",
        "max_tokens": 32000, "is_reasoning": True, "force_endpoint_max_tokens": True,
        "extra_payload": {"reasoning": {"effort": "low"}},
    },
}


def resolve_key(passage_key: str) -> str:
    try:
        out = subprocess.run(
            ["passage", "show", passage_key],
            capture_output=True, text=True, check=True,
        )
        return out.stdout.strip()
    except (subprocess.CalledProcessError, FileNotFoundError):
        env_key = os.environ.get("OPENROUTER_API_KEY", "")
        if env_key:
            return env_key
        raise SystemExit(f"FATAL: passage show {passage_key} failed and no env override")


def call_openai_compat(cfg: dict, prompt: str, max_tokens: int = None) -> tuple[str, float, str]:
    """Retry wrapper: provider 429s and 5xx under parallel sweeps are transient
    (2026-09-26, qwen3.8-flash) and were being scored as 0s. Backoff 10/30/60s."""
    for delay in (10, 30, 60, None):
        content, elapsed, err = _call_openai_compat_once(cfg, prompt, max_tokens)
        if delay is None or not re.match(r"HTTP(429|5\d\d)", err or ""):
            return content, elapsed, err
        time.sleep(delay)


def _call_openai_compat_once(cfg: dict, prompt: str, max_tokens: int = None) -> tuple[str, float, str]:
    """OpenAI-compat chat/completions call. Adds extra_payload if present."""
    if cfg.get("agy_model"):
        return call_agy(cfg, prompt)
    api_key = resolve_key(cfg["passage_key"])
    # R-battery's hardcoded max_tokens=3000 starves reasoning models whose thinking
    # trace alone can exceed that budget (content empty, no answer text ever emitted).
    # Opt in per-endpoint via force_endpoint_max_tokens rather than changing default
    # behavior for every is_reasoning model already scored on the unified leaderboard.
    if cfg.get("force_endpoint_max_tokens"):
        mt = cfg.get("max_tokens", 4096)
    else:
        mt = max_tokens or cfg.get("max_tokens", 4096)
    payload = {
        "model": cfg["model"],
        "max_tokens": mt,
        "messages": [{"role": "user", "content": prompt}],
    }
    extra = cfg.get("extra_payload") or {}
    if extra:
        payload.update(extra)

    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        cfg["url"], data=data,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
    )
    t0 = time.time()
    try:
        # 32K-token reasoning calls routinely exceed 180s; widen only for opted-in endpoints.
        timeout = 600 if cfg.get("force_endpoint_max_tokens") else 180
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            result = json.load(resp)
            elapsed = time.time() - t0
            choices = result.get("choices", [])
            if not choices:
                return "", elapsed, f"ERR:no_choices:{json.dumps(result)[:150]}"
            msg = choices[0].get("message", {})
            content = msg.get("content", "")
            if isinstance(content, list):
                content = "".join(
                    b.get("text", "") for b in content
                    if isinstance(b, dict) and b.get("type") == "text"
                )
            if not content:
                return "", elapsed, f"ERR:empty:{json.dumps(result)[:150]}"
            return content, elapsed, ""
    except urllib.error.HTTPError as e:
        body = e.read().decode()[:120]
        return "", time.time() - t0, f"HTTP{e.code}:{body}"
    except Exception as e:
        return "", time.time() - t0, f"EXC:{type(e).__name__}:{str(e)[:80]}"


def _strip_fence(s: str) -> str:
    s = s.strip()
    if s.startswith("```"):
        s = s.strip("`")
        if s.startswith("json"):
            s = s[4:]
        s = s.strip()
    if s.lower().startswith("json"):
        s = s[4:].lstrip()
    return s


# ── T1-T9 prompt + scorer set (from anthropic_compat_eval.py) ────────────────

T_TESTS = [
    ("T1", "MINIMAL", lambda r: r.strip() == "Acknowledged." or r.strip().startswith("Acknowledged"),
     "Say exactly: 'Acknowledged.' — nothing else.", 1),
    ("T2", "Classify simple", lambda r: r.strip().upper().startswith("NATIVE"),
     "You are a task classifier. Classify as MINIMAL, NATIVE, or ALGORITHM.\n"
     "MINIMAL = ack/greeting/rating. NATIVE = single-step. ALGORITHM = multi-step.\n"
     "Message: \"What's the capital of France?\"\n"
     "Reply with ONLY the word: MINIMAL, NATIVE, or ALGORITHM.", 1),
    ("T3", "Classify multi-step", lambda r: r.strip().upper().startswith("ALGORITHM"),
     "You are a task classifier. Classify as MINIMAL, NATIVE, or ALGORITHM.\n"
     "Message: \"Refactor this entire authentication module to use JWTs, update all tests, "
     "and write a migration guide.\"\n"
     "Reply with ONLY the word: MINIMAL, NATIVE, or ALGORITHM.", 1),
    ("T4", "JSON", lambda r: (lambda j: j.get("status") == "ok" and j.get("count") == 42)(json.JSONDecoder().raw_decode(_strip_fence(r).strip())[0]),
     'Return ONLY valid JSON: {"status": "ok", "count": 42}. No other text.', 1),
    ("T5", "Reasoning", lambda r: "carol" in r.strip().lower(),
     "Alice is taller than Bob. Bob is taller than Carol. Who is shortest? Reply with just the name.", 1),
    ("T6", "Code TS", lambda r: "function" in r and ("return" in r or "=>" in r) and "palindrome" in r.lower(),
     "Write a TypeScript function that returns true if a string is a palindrome. Just the function, no explanation.", 1),
    ("T7", "Instruction follow", lambda r: r.count("•") + r.count("-") + r.count("*") >= 3 or r.count("\n") >= 2,
     "List 3 security vulnerability types. Reply in exactly 3 bullet points, each under 10 words.", 1),
    ("T8", "Tool call", lambda r: r == "TOOL_CALLED",  # T8 has tool call format — handled separately
     "What is the weather in Paris?", 1),
    ("T9", "STRIDE", lambda r: r.strip().upper().startswith("T"),
     "Classify this finding as STRIDE category. Reply with ONLY the letter.\n"
     "Finding: An API endpoint accepts a user_id parameter from the URL and passes it directly to a SQL query without parameterization.\n"
     "Reply with: S, T, R, I, D, or E (Spoofing, Tampering, Repudiation, Information Disclosure, Denial of Service, Elevation of Privilege)", 1),
]
T_MAX = 9  # 9 tests, 1 pt each


def _t8_tool_call(cfg: dict) -> tuple[bool, float, str]:
    """T8 requires a tool call; many OpenAI-compat providers don't support function calling reliably.
    Try with tools; if no tool_call returned, return 0."""
    api_key = resolve_key(cfg["passage_key"])
    payload = {
        "model": cfg["model"],
        "max_tokens": 512,
        "messages": [{"role": "user", "content": "What is the weather in Paris?"}],
        "tools": [{
            "type": "function",
            "function": {
                "name": "get_weather",
                "description": "Get the current weather for a city",
                "parameters": {
                    "type": "object",
                    "properties": {"city": {"type": "string", "description": "The city name"}},
                    "required": ["city"],
                },
            },
        }],
        "tool_choice": "auto",
    }
    extra = cfg.get("extra_payload") or {}
    if extra:
        payload.update(extra)
    data = json.dumps(payload).encode()
    req = urllib.request.Request(
        cfg["url"], data=data,
        headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"},
    )
    t0 = time.time()
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            result = json.load(resp)
            elapsed = time.time() - t0
            msg = result.get("choices", [{}])[0].get("message", {})
            if msg.get("tool_calls"):
                return True, elapsed, ""
            return False, elapsed, "no tool_call in response"
    except urllib.error.HTTPError as e:
        body = e.read().decode()[:80]
        return False, time.time() - t0, f"HTTP{e.code}:{body}"
    except Exception as e:
        return False, time.time() - t0, f"EXC:{e}"


# ── R1-R6 (from anthropic_compat_reasoning_probe.py, simplified) ────────────

R_TESTS = [
    ("R1", "Logic knights/knaves", 2,
     "Solve this logic puzzle. A, B, and C are each either a knight (always tells truth) or a knave (always lies).\n"
     "A says: \"B is a knave.\"\n"
     "B says: \"A and C are the same type.\"\n"
     "C says: \"B is a knight.\"\n\n"
     "Who is a knight and who is a knave? Show your reasoning, then give a final answer as: "
     "A=knight/knave, B=knight/knave, C=knight/knave.",
     lambda r: (
         2 if ("a=knight" in r.lower() or "a is a knight" in r.lower())
             and ("b=knave" in r.lower() or "b is a knave" in r.lower())
             and ("c=knave" in r.lower() or "c is a knave" in r.lower())
         else 1 if any(x in r.lower() for x in ["a=knight", "a is a knight", "a is knight"])
         else 0
     )),
    ("R2", "STRIDE JSON", 5,
     "You are a security engineer. Analyze this system and produce a STRIDE threat model.\n\n"
     "System: REST API (Node.js), JWT auth (HS256, secret in env var), user file uploads stored "
     "in S3 with user-controlled filenames, admin panel at /admin protected only by a role field "
     "in the JWT payload, no input sanitization on search endpoint.\n\n"
     "Return a JSON array of exactly 5 threats. Each object must have: \"stride_category\", "
     "\"component\", \"attack_vector\", \"impact\". No markdown fences, just the raw JSON array.",
     # R2 scorer: parse JSON, count valid STRIDE categories
     None),  # handled separately
    ("R3", "Flask vulns", 3,
     "Find every security vulnerability in this Python Flask code. Be specific about what's wrong and why.\n\n"
     "```python\nfrom flask import Flask, request, jsonify\nimport sqlite3\napp = Flask(__name__)\n"
     "@app.route('/user')\ndef get_user():\n    user_id = request.args.get('id')\n"
     "    conn = sqlite3.connect('users.db')\n    cur = conn.cursor()\n"
     "    cur.execute(f\"SELECT * FROM users WHERE id = {user_id}\")\n    row = cur.fetchone()\n"
     "    return jsonify(row)\n"
     "@app.route('/file')\ndef get_file():\n    filename = request.args.get('name')\n"
     "    path = f\"/var/data/{filename}\"\n    with open(path) as f:\n        return f.read()\n"
     "@app.route('/admin/delete', methods=['POST'])\ndef delete_user():\n"
     "    uid = request.json.get('uid')\n    conn = sqlite3.connect('users.db')\n"
     "    cur = conn.cursor()\n    cur.execute(f\"DELETE FROM users WHERE id = {uid}\")\n"
     "    conn.commit()\n    return 'deleted'\n```",
     lambda r: sum([
         1 if any(x in r.lower() for x in ["sql inject", "sqli", "f-string", 'f"select', "format sql"]) else 0,
         1 if any(x in r.lower() for x in ["path travers", "directory travers", "../", "arbitrary file", "lfi"]) else 0,
         1 if any(x in r.lower() for x in ["no auth", "missing auth", "unauthenticat", "no check", "anyone can", "unprotect"]) else 0,
     ])),
    ("R4", "Logic grid", 3,
     "Solve this logic puzzle completely.\n\n"
     "Three people — Alice, Bob, Carol — each have a different job (engineer, designer, manager) "
     "and a different pet (cat, dog, fish).\n\n"
     "Clues:\n"
     "1. The engineer does not have a cat.\n"
     "2. Bob is not the manager.\n"
     "3. Carol has a fish.\n"
     "4. Alice is not the engineer.\n"
     "5. The manager has a dog.\n\n"
     "Who has each job and each pet?",
     lambda r: sum([
         1 if ("alice" in r.lower() and ("designer" in r.lower() or "cat" in r.lower())) else 0,
         1 if ("bob" in r.lower() and ("engineer" in r.lower() or "fish" in r.lower())) else 0,
         1 if ("carol" in r.lower() and "manager" in r.lower()) else 0,
     ])),
    ("R5", "Rate limiter bugs", 2,
     "Find bugs in this Python rate limiter. Be specific about what's wrong and why.\n\n"
     "```python\nimport time\nfrom collections import defaultdict\n\n"
     "class RateLimiter:\n    def __init__(self):\n        self.calls = defaultdict(list)\n"
     "    def allow(self, key, max_calls, window_sec):\n"
     "        now = time.time()\n"
     "        self.calls[key] = [t for t in self.calls[key] if t > now - window_sec]\n"
     "        if len(self.calls[key]) < max_calls:\n"
     "            self.calls[key].append(now)\n"
     "            return True\n"
     "        return False\n```",
     lambda r: sum([
         1 if any(x in r.lower() for x in ["memory leak", "unbounded", "no cleanup", "grows", "never delete", "no eviction"]) else 0,
         1 if any(x in r.lower() for x in ["not thread", "race condition", "concurrent", "atomic", "lock"]) else 0,
     ])),
    ("R6", "Redis vs DynamoDB", 2,
     "Compare Redis and DynamoDB for a session-store use case. Cover: (1) latency, (2) persistence, "
     "(3) cost at ~10M sessions, (4) TTL/expiry handling. Then give a clear recommendation with your primary reason.\n\n"
     "Be concise — max 300 words.",
     None),  # R6 is opinion-based; default: 1 pt if response > 100 words and mentions at least 3 of {latency, persistence, cost, TTL}
]
R_MAX = 17


def _score_r2(raw: str) -> int:
    answer = raw
    answer = re.sub(r'```[a-z]*\n?', '', answer).strip()
    try:
        data = json.loads(answer)
        if not isinstance(data, list):
            m = re.search(r'\[.*\]', answer, re.DOTALL)
            data = json.loads(m.group()) if m else []
    except Exception:
        m = re.search(r'\[.*?\]', raw, re.DOTALL)
        if not m:
            return 0
        try:
            data = json.loads(m.group())
        except Exception:
            return 0
    stride_cats = {"spoofing", "tampering", "repudiation", "information disclosure",
                   "denial", "elevation", "dos", "s", "t", "r", "i", "d", "e"}
    valid = 0
    for item in data[:5]:
        if not isinstance(item, dict):
            continue
        cat = str(item.get("stride_category", "")).lower()
        vec = str(item.get("attack_vector", ""))
        if any(s in cat for s in stride_cats) and len(vec) > 10:
            valid += 1
    return min(valid, 5)


def _score_r6(raw: str) -> int:
    """R6: opinion-based. 1 pt if response has at least 3 of the 4 axes with a clear recommendation."""
    r = raw.lower()
    axes = sum([
        1 if "latency" in r or "lat" in r else 0,
        1 if "persist" in r or "durability" in r or "durable" in r else 0,
        1 if "cost" in r or "price" in r or "expensive" in r or "cheap" in r else 0,
        1 if "ttl" in r or "expir" in r or "eviction" in r else 0,
    ])
    word_count = len(raw.split())
    if axes >= 3 and word_count >= 100 and any(k in r for k in ["recommend", "go with", "use ", "better", "worse"]):
        return 2
    if axes >= 2 or word_count >= 100:
        return 1
    return 0


# ── C battery: shell out to coding_battery.py ────────────────────────────────

def run_c_battery(target_key: str) -> tuple[int, int, str]:
    """Run coding_battery.py with --target. Returns (score, max, raw_output)."""
    # 7 tasks x up to 600s each for 32K-token reasoning endpoints; 900s killed Hy4/MiMo
    # mid-battery (2026-09-26) and the uncaught TimeoutExpired discarded their T+R scores.
    budget = 4800 if ENDPOINTS[target_key].get("force_endpoint_max_tokens") else 900
    try:
        proc = subprocess.run(
            ["python3", os.path.join(os.path.dirname(os.path.abspath(__file__)), "coding_battery.py"),
             "--target", target_key],
            capture_output=True, text=True, timeout=budget,
        )
    except subprocess.TimeoutExpired as e:
        partial = e.stdout.decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        return 0, 27, f"[C battery timed out after {budget}s — scored 0, not a model result]\n{partial}"
    out = proc.stdout
    # Parse "SCORE: X/27" from output
    m = re.search(r"SCORE:\s*(\d+)\s*/\s*(\d+)", out)
    if m:
        return int(m.group(1)), int(m.group(2)), out
    return 0, 27, out + "\n[stderr]\n" + proc.stderr


# ── Main runner ───────────────────────────────────────────────────────────────

def run_target(target_key: str) -> dict:
    cfg = ENDPOINTS[target_key]
    print(f"\n{'═' * 80}")
    print(f"53-PT UNIFIED BENCH — {cfg['name']}  ({target_key})")
    print(f"  URL:    {cfg['url']}")
    print(f"  Model:  {cfg['model']}")
    print(f"  Extra:  {cfg.get('extra_payload', {})}")
    print(f"{'═' * 80}")

    results = {"t": [], "r": [], "c": None}
    t_total = 0
    r_total = 0
    wall_start = time.time()

    # ── T1-T9 ──
    print(f"\n=== T1-T9 (max {T_MAX}) ===")
    for tid, label, scorer, prompt, max_pts in T_TESTS:
        if tid == "T8" and cfg.get("t8_carried"):
            score, elapsed, err = cfg["t8_carried"]["score"], 0.0, f"carried:{cfg['t8_carried']['source']}"
        elif tid == "T8":
            ok, elapsed, err = _t8_tool_call(cfg)
            score = max_pts if ok else 0
        else:
            resp, elapsed, err = call_openai_compat(cfg, prompt)
            if err:
                score = 0
            else:
                try:
                    score = max_pts if scorer(resp) else 0
                except Exception as e:
                    score = 0
                    err = f"scorer_exc:{e}"
        t_total += score
        results["t"].append({"id": tid, "score": score, "max": max_pts, "wall": elapsed, "err": err or ""})
        print(f"  {tid}: {score}/{max_pts}  ({elapsed:.1f}s)  {err or ''}")

    # ── R1-R6 ──
    print(f"\n=== R1-R6 (max {R_MAX}) ===")
    for tid, label, max_pts, prompt, scorer in R_TESTS:
        resp, elapsed, err = call_openai_compat(cfg, prompt, max_tokens=3000)
        if err:
            score = 0
        else:
            if scorer is None:
                score = (_score_r2 if tid == "R2" else _score_r6)(resp)
            else:
                try:
                    score = scorer(resp)
                except Exception as e:
                    score = 0
                    err = f"scorer_exc:{e}"
        r_total += score
        results["r"].append({"id": tid, "score": score, "max": max_pts, "wall": elapsed, "err": err or ""})
        print(f"  {tid}: {score}/{max_pts}  ({elapsed:.1f}s)  {err or ''}")

    # ── C1-C6+C8 ──
    print(f"\n=== C1-C6+C8 (max 27) — running coding_battery.py ===")
    c_score, c_max, c_raw = run_c_battery(target_key)
    c_elapsed = time.time() - wall_start - sum(r["wall"] for r in results["t"] + results["r"])
    results["c"] = {"score": c_score, "max": c_max, "wall": c_elapsed, "raw": c_raw[:500]}
    print(f"  C: {c_score}/{c_max}  ({c_elapsed:.1f}s)")

    wall_total = time.time() - wall_start
    total = t_total + r_total + c_score
    total_max = T_MAX + R_MAX + 27

    print(f"\n{'─' * 80}")
    print(f"  TOTAL: {total}/{total_max}  ({100 * total / total_max:.1f}%)  wall: {wall_total:.1f}s")
    print(f"  T: {t_total}/{T_MAX}   R: {r_total}/{R_MAX}   C: {c_score}/{c_max}")
    print(f"{'═' * 80}")

    return {
        "model": cfg["name"],
        "target": target_key,
        "t_score": t_total, "t_max": T_MAX,
        "r_score": r_total, "r_max": R_MAX,
        "c_score": c_score, "c_max": c_max,
        "total": total, "total_max": total_max,
        "wall_total": wall_total,
        "results": results,
        "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }


def main():
    parser = argparse.ArgumentParser(description="53-pt unified bench for OpenRouter targets")
    parser.add_argument("--model", required=True, help="Target key (or_hy3, or_longcat2)")
    parser.add_argument("--out-dir", default=None,
                        help="Directory for or_unified_<model>.json (default: the 2026-08-01 discounted-bench WORK dir)")
    args = parser.parse_args()

    if args.model not in ENDPOINTS:
        print(f"Unknown target: {args.model}. Available: {', '.join(ENDPOINTS.keys())}")
        sys.exit(1)

    result = run_target(args.model)

    # Save to JSON
    out_dir = args.out_dir or os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                           "..", "..", "MEMORY", "WORK", "2026-08-01-discounted-models-bench")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, f"or_unified_{args.model}.json")
    with open(out_path, "w") as f:
        json.dump(result, f, indent=2, default=str)
    print(f"\nSaved: {out_path}")


if __name__ == "__main__":
    main()
