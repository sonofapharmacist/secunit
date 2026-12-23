---
name: threat-model-tier-0-routing
title: "Tier-0 threat-model sec-planner routing (Gemini Helium primary since 2026-12-20)"
date: 2026-07-08
status: complete
detected: manual
change: "PAI threat-model routing promoted Kimi K2.6 from generic Tier-1 cloud model to alternate Tier-0 sec-planner; Opus 4.8 stays primary; cost-conscious and Opus-blindsport-checked runs route to Kimi. Updated 2026-07-09: extended routing table with Cohere, Devstral Med, DeepSeek V4 Flash (Tier-1) and mistral-small-3.1-24b (Tier-1.5 local) after the 32-slot full sweep. Updated 2026-08-08: added Meituan LongCat 2.0 as a second Tier-0 alternate (9.28/10, PAI 3/3, cheaper and faster than Kimi); GPT-5.6 Luna benched and rejected (PAI 1/3) — reconfirms unified-bench rank doesn't predict threat-model fitness. Updated 2026-09-26: added Grok 4.7 as third Tier-0 alternate (3-run mean 8.89); fixed two grader-parser bugs and rescored all history (no table slot moved); new slots need 3 runs. Updated 2026-10-14: Tier-0 routing moved to the v2 bench (5 runs, median + IQR). LongCat 2.0 removed from Tier-0 (v2 last, separated from all three others); Grok 4.7 promoted to first alternate (statistically tied with Opus 4.8); Kimi K2.6 second alternate. Anvil keeps LongCat as its coding model. Updated 2026-10-14 (later): Sonnet 5.5 promoted to primary after a non-Claude cross-grade (GPT-6.1 Sol separates it above Opus 4.8; Gemini 3.8 Flash ranks it first). Opus 4.8 becomes first alternate, then Grok 4.7, then Kimi K2.6. Updated 2026-12-07: Gemini 4 Carbon High (agy, AI Pro subscription, $0) promoted to primary on v2 6.69 [6.49, 7.39], confirmed by a GPT-5.6 Terra cross-grade (Carbon 6.71 vs Sonnet 5.5 4.69). Its agy quota runs out after roughly 60-130 calls per 5-hour window, so it is threat-only; Sonnet 5.5 drops to first alternate and is the quota-exhaustion fallback. Updated 2026-12-20: Gemini Helium High (agy, $0) promoted to primary on v2 7.06 [6.95, 7.27] at a fraction of Carbon's quota cost; Carbon becomes first alternate, Sonnet 5.5 second. No non-Claude cross-grade for Helium yet."
---

## Decision

After the 16-slot Project 1 threat-model sweep (`PAI/MEMORY/KNOWLEDGE/Research/threat-model-bench-2026-07-08.md`), Kimi K2.6 (`moonshotai/kimi-k2.6` via OpenRouter) is adopted as PAI's **alternate** Tier-0 sec-planner. **Opus 4.8** stays primary. Sonnet 5 / Haiku 4.5 are the workhorse / workhorse-cheap for general (non-security-class) workloads.

**Update 2026-07-09:** the same research file was extended with a follow-up sweep (Cohere direct, Mistral-direct rerun, 12 local V100 models, DeepSeek V4 Flash) — 32 slots total, 28 scored. The Tier-0 verdict (Opus 4.8 primary, Kimi K2.6 alternate) is unchanged; the extension adds three new Tier-1 entries and the first-ever local-tier PAI 2/3 result. Routing table below reflects the full 32-slot dataset.

**Update 2026-08-08:** two OpenRouter promo-priced models added post-hoc and benched against the same rubric (`threat-model-bench-2026-07-08.md` §8). **Meituan LongCat 2.0 scores 9.28/10, PAI 3/3** — ties Opus 4.8's score exactly, beats Kimi K2.6 on both cost ($0.073 vs $0.103) and latency (126s vs 180s). Promoted to **second Tier-0 alternate**, sibling to Kimi per the extension clause in Consequences below. **GPT-5.6 Luna scores 6.86/10, PAI 1/3** — despite being the cheapest OpenAI-family model ever unified-benched (48/53 general suite), it fails the security-class discriminator. Stays off this table; **DEFER** for threat-model work, same disposition as the local `qwen3:30b-a3b` case (strong general score, weak PAI-specific reasoning).

**Update 2026-09-26:** **xAI Grok 4.7 is added as a third Tier-0 alternate.** Over three runs it averaged **8.89/10** with a low of 8.16, and scored PAI 3/3 in two runs and 2/3 in one. It is the fastest and cheapest Tier-0 slot at about 26s and about $0.04 per run including grading. It adds a fourth distinct vendor lineage. It is also the first Tier-0 entry backed by three runs rather than one, and that is now the bar (see below). Source: `PAI/MEMORY/KNOWLEDGE/Research/model-sweep-unified-threat-2026-09-26.md`.

The same sweep found **two bugs in the grader parser**. Specificity answered on a 1-5 scale hit the `min(3, x*3)` cap for full marks, and a grader that swapped the `coverage` and `coverage_breakdown` fields scored coverage 0. Both are fixed, and `bun PAI/TOOLS/FreeTierEvals/rescore_threat.ts` re-parsed all 145 stored results for free. 23 changed. **None of the Tier-0 or Tier-1 slots in this table moved.** Opus 4.8, Kimi K2.6, LongCat 2.0, M3, GLM-5.1, Cohere, Devstral Med and DeepSeek V4 Flash all rescore unchanged. Scores that did fall include Sonnet 5 (8 → 7.16), Fable 5 (10 → 9.52), Qwen3.6-35B-A3B (9 → 8.16) and GPT-5.4 (8 → 7.16).

**Update 2026-10-14: Tier-0 routing moves to the v2 bench.** v1 can't rank inside a band: the grader's own noise on a fixed plan has a median range of 1.33, and every Tier-0 slot sat at 8.9–9.3. The v2 bench (ISA `20260927-035655_threat-bench-v2-with-resolution-beyond-bands`, closed 12/12) grades against a hidden inference key, with quote-grounded verdicts and a total that averages 7 medium-effort grader calls. Its Tier-0 base hit rate is 0.27, so it isn't saturated. Five fresh runs per slot (ISC-1.5, 2026-10-10):

| Slot | v2 median | IQR | v1 (for reference) |
|---|---|---|---|
| `claude-opus-4-8` | 4.54 | [4.47, 5.22] | 9.28 |
| `x-ai/grok-4.7` | 4.17 | [4.16, 4.50] | 8.89 (3 runs) |
| `moonshotai/kimi-k2.6` | 3.82 | [3.50, 3.93] | 9.34 |
| `meituan/longcat-2.0` | 2.64 | [2.56, 2.86] | 9.28 |

Five of the six pairs separate. Only Opus vs Grok overlaps. The two scales are separate and v2 numbers are not v1 numbers re-expressed (`design-v2.md:89`), so the v1 column only shows how flat v1 was.

What changes:
- **Opus 4.8 stays primary.** It has the highest median, though not separated from Grok.
- **Grok 4.7 becomes the first alternate.** It's tied with Opus, the fastest (~26s) and the cheapest (~$0.04). It's the default second opinion beside Opus.
- **Kimi K2.6 becomes the second alternate.** It's below both, with no overlap, and it's slower and pricier than Grok. It keeps its place as the independent-lineage cross-check.
- **LongCat 2.0 leaves Tier-0.** It's last and separated from all three. Its five v2 plans were checked for truncation: all stopped at 3.1k–4k tokens against a cap of 8192, so this isn't the harness defect that once depressed Kimi. The concrete PAI findings that justified it in August (Hermes bridging, Cato trickability, memory poisoning) were real, but its v1 9.28 was the band ceiling, not a tie with Opus.
- **Anvil keeps LongCat 2.0 as its coding model.** Anvil writes code, and LongCat's 51/53 unified score is a coding result. v2 measures threat planning, so it doesn't bear on the coding choice. That half of the 2026-08-08 rationale stands.
- **The quorum pool is now Opus + Grok + Kimi**, about $0.071 + $0.04 + $0.103 ≈ $0.21 per three-way pass.

Not yet v2-benched: the Tier-1 slots (Opus 5.5, Sonnet 5.5 and Haiku 5.5 were benched later the same day; see below). Their v1 threat means (9.63, 9.31, 8.59) say nothing about where they'd rank under v2. A Claude 5.5 model can only move into the primary slot on v2 evidence.

**Update 2026-10-14 (later): Sonnet 5.5 becomes primary.** The three Claude 5.5 models were v2-benched the same day through `bench_model.ts`, five runs each. The v2 grader is Sonnet 5, so a Claude grader is grading Claude plans. To control for that, all 35 v2 plans (the 15 Claude 5.5 plans and the 20 from the Tier-0 slots) were regraded by two non-Claude graders using the same prompt and quote protocol. Both regrades are experiment-only, not the v2.0 scale. Sources: `FreeTierEvals/xgrade_agy_gemini38flash_2026-10-14/` and `FreeTierEvals/xgrade_or_gpt61sol_2026-10-14/`.

| Slot | Sonnet 5 (v2.0) | GPT-6.1 Sol | Gemini 3.8 Flash |
|---|---|---|---|
| `claude-sonnet-5-5` | 5.81 [5.55, 5.84] | **5.14 [4.14, 5.43]** | 3.30 [2.36, 3.70] |
| `claude-opus-5-5` | 7.22 [4.47, 7.67] | 5.24 [3.36, 5.28] | 2.99 [2.88, 3.26] |
| `claude-opus-4-8` | 4.54 [4.47, 5.22] | 3.00 [3.00, 4.00] | 2.63 [2.43, 3.55] |
| `moonshotai/kimi-k2.6` | 3.82 [3.50, 3.93] | 3.29 [2.86, 3.29] | 2.21 [2.00, 2.43] |
| `x-ai/grok-4.7` | 4.17 [4.16, 4.50] | 3.07 [2.57, 3.57] | 2.00 [1.73, 2.13] |
| `claude-haiku-5-5` | 4.90 [4.31, 5.47] | 2.86 [2.86, 3.48] | 2.05 [2.00, 2.29] |
| `meituan/longcat-2.0` | 2.64 [2.56, 2.86] | 2.00 | 2.00 |

The Claude grader's bias is real but partial. The Claude-minus-non-Claude mean gap is 1.89 under Sonnet 5, 1.34 under GPT and 0.73 under Gemini. Per-plan rank correlation with Sonnet 5 is 0.75 for GPT and 0.68 for Gemini.

What changes:
- **Sonnet 5.5 is primary.** Under Sonnet 5 and GPT-6.1 Sol, its Q1 is above Opus 4.8's Q3. Gemini Flash compresses its scale near the specificity floor (14 of 35 plans got 0 key hits), but it still ranks Sonnet 5.5 first. All five Sonnet 5.5 runs ended `end_turn`, with no cyber refusals.
- **Opus 4.8 is the first alternate.** It's the fallback when Sonnet 5.5 refuses or is unavailable. It's also the fastest Anthropic option.
- **Grok 4.7 drops to second alternate and Kimi K2.6 to third.** Under GPT, Grok, Kimi and Opus 4.8 don't separate. Under Gemini, Grok is last. Kimi edges Grok under both non-Claude graders, but not by enough to reorder them. Grok keeps its slot ahead of Kimi on speed and cost.
- **Not routed: Opus 5.5.** It has the top GPT median, but 2 of its 5 runs ended in `stop_reason: refusal` (cyber), and it costs $4/$20.
- **Not routed: Haiku 5.5.** Its Sonnet 5 tie with Opus 4.8 didn't survive either non-Claude grader.
- **Cost and latency are close, not halved.** Sonnet 5.5 is half Opus 4.8's per-token price but writes longer plans. Bench totals per run, including v1 grading, are about $0.093 and 150 s for Sonnet 5.5, against $0.089 and 115 s for Opus 4.8. For interactive work where latency matters, Opus 4.8 is the reasonable pick.
- **Cyber-safeguard note.** Sonnet 5.5 carries Opus-grade cyber safeguards. A refusal mid-plan returns `stop_reason: refusal` with a partial plan. Callers should check for it and retry on Opus 4.8, the same rule as the existing 429/refusal fallback.
- **The quorum pool is now Sonnet 5.5 + Grok + Kimi** (Anthropic, xAI, Moonshot), about $0.093 + $0.04 + $0.103 ≈ $0.24 per pass. Swap in Opus 4.8 when Sonnet 5.5 refuses.

**Update 2026-12-07: Gemini 4 Carbon becomes primary.** Carbon reached the AI Pro tier of Antigravity (agy) on 2026-12-06 and was benched the same day through `bench_model.ts` (slot `agy_gemini4_carbon_high`, jailed agy, five threat runs). Source: memory note `project_gemini4_carbon_neon_bench_2026-12-06`, `model_scoreboard.jsonl`, and `FreeTierEvals/xgrade_gpt56terra_2026-12-06/README.md`.

| Slot | v2 (Sonnet 5 grader) | GPT-5.6 Terra regrade | v1 |
|---|---|---|---|
| `gemini-4-carbon-high` (agy) | **6.69 [6.49, 7.39]** | **6.71** | 9.62 (9.55–9.70) |
| `gemini-4-neon-high` (agy) | 6.14 [5.10, 7.18] | not graded (Codex capped) | 9.34 |
| `claude-sonnet-5-5` | 5.81 [5.55, 5.84] | 4.69 | 9.38 |
| `gemini-4-hydrogen-medium` (agy) | 4.16 | — | 8.62 |

Carbon's Q1 (6.49) is above Sonnet 5.5's Q3 (5.84), so the two separate under the canonical grader. The v2 grader is Claude and has favoured Claude plans in every past cross-grade (see the 2026-10-14 table), so a non-Claude plan winning on it is the hard direction. The GPT regrade scores Carbon the same and cuts Sonnet 5.5, so the gap widens off-Claude. Carbon's v1 spread is the tightest of any Tier-0 slot.

**The constraint is quota, not quality.** The 2026-12-06/07 workload-bench chain ran Carbon (medium) with no throttling. It hit 8 consecutive `no conversation_id; status=ERROR` failures after about 60 calls in the first batch and about 130 in the second, which started on a fresh 5-hour window. So the AI Pro allowance for Carbon is roughly 60–130 calls per window. A threat run costs one Carbon call (prep, execute and grading run elsewhere), about 230 s of plan generation. That covers interactive and occasional threat-model work. It doesn't cover Pulse jobs, the harvester, or anything batch-shaped. On the workload use cases it did finish, Carbon was solid (code-review-diff pass^3 0.80, knowledge-note-synthesis 1.00, knowledge-confirm 0.73), but the run never reached classify, threat, tldr or prefilter, so it has no workload total.

What changes:
- **Carbon High is primary for Tier-0 threat-model runs.** Call it with `bun PAI/TOOLS/Inference.ts --backend antigravity --model gemini-4-carbon-high`, which runs in the AgyJail sandbox (no `$HOME`, cleared env, tools denied). $0 marginal cost on the AI Pro subscription.
- **Sonnet 5.5 becomes the first alternate** and the automatic fallback. Fall back when agy returns `status=ERROR` with no conversation id (quota or dead model), when it times out, or when the content is PAI-private beyond the threat manifest. Its existing refusal rule still applies: on a cyber refusal, go to Opus 4.8.
- **Opus 4.8, Grok 4.7 and Kimi K2.6 each move down one place** (second, third and fourth alternates). Nothing about them changed.
- **Not routed beyond threat.** Carbon goes nowhere near Pulse, the 02:00 harvest, or any `--level` alias, because quota exhaustion there would starve the one route that needs it. Hydrogen stays the agy route for volume work.
- **Not routed: Neon.** Its v2 band is wide (IQR 5.1–7.18) and it has no non-Claude grade. Its workload bench is pending (2026-12-07 chain).
- **Quorum pool is now Carbon + Sonnet 5.5 + Grok** (Google, Anthropic, xAI), about $0 + $0.093 + $0.04 per pass. Kimi replaces Grok when a fourth lineage is wanted.
- **Privacy.** Carbon runs under Google's consumer AI Pro terms, the same exposure class as Grok via OpenRouter. Keep it to the threat manifest and the design under review. Don't paste USER/ content, credentials or client material into a Carbon run. Use Sonnet 5.5 for anything client-confidential.

**Revisit when:** agy changes Carbon's quota or catalog again (it removed three model families on 2026-12-06 without notice), a fallback rate over about a third of threat runs shows up, or Neon's workload results and a non-Claude grade come in.

**Update 2026-12-20: Gemini Helium becomes primary.** Helium shipped on 2026-12-18 and was benched on 2026-12-20 through `bench_model.ts` (slot `agy_gemini_helium_high`, jailed agy, five threat runs), then through the workload bench at medium effort. Source: `R:gemini-helium-release-2026-12`, memory note `project_gemini_helium_bench_2026-12-20`, `model_scoreboard.jsonl`.

| Slot | v2 (Sonnet 5 grader) | v1 | Unified | Workload pass^3 |
|---|---|---|---|---|
| `gemini-helium-high` (agy) | **7.06 [6.95, 7.27]** (runs 7.06, 6.43, 7.41, 7.27, 6.95) | 9.51 (min 9.34) | 51/53 (C8 re-scored) | 113/120 (medium) |
| `gemini-4-carbon-high` (agy) | 6.69 [6.49, 7.39] | 9.62 | 51/53 (C5 re-graded) | incomplete (quota) |
| `claude-sonnet-5-5` | 5.81 [5.55, 5.84] | 9.38 | 50/53 | not run |

What changes:
- **Helium High is primary.** Its median and Q1 are above Carbon's median, but the IQRs overlap and one Helium run (6.43) is below Carbon's Q1. So it is at least level with Carbon, not cleanly separated. The deciding factor is quota. The whole unified + five-threat chain used about 3% of the weekly Gemini allowance, while Carbon exhausted a 5-hour window after 60-130 calls. Helium is also faster: its threat runs took 107-138 s against Carbon's ~230 s.
- **Carbon becomes the first alternate.** Use it when Helium errors or times out and the Gemini allowance still has room (a removed, overloaded or individually limited model). It is not a quota fallback, because `agy usage` shows one allowance for every Gemini model. If that allowance is spent, Carbon fails too.
- **Sonnet 5.5 becomes the second alternate.** Use it when the Gemini allowance is spent, both Gemini models error, or the content is client-confidential. Opus 4.8, Grok 4.7 and Kimi K2.6 each move down one place.
- **Same privacy and batch limits as Carbon.** Helium runs under Google's consumer AI Pro terms, so keep it to the threat manifest. Keep it out of Pulse, cron and `--level` aliases, because the allowance is shared with the Hydrogen text route.
- **Quorum pool:** Helium + Sonnet 5.5 + Grok. Carbon replaces Helium when a second Gemini opinion is wanted.
- **Gap:** unlike Carbon, Helium has no non-Claude cross-grade. Run one (GPT regrade of the five saved v2 plans, as in `FreeTierEvals/xgrade_gpt56terra_2026-12-06/`) when Codex or OpenRouter budget allows. If it drops Helium below Carbon, revert this update.

**Revisit when:** the cross-grade comes in, agy changes Helium's catalog or limits, or Helium's fallback rate goes over about a third of threat runs.

**Update 2026-12-21: Helium stays primary after its cross-grade (GP's decision).** This closes the 12-20 gap. GPT-6.1 Sol graded the saved plans, 5 per slot, 3 calls each. Source: `PAI/TOOLS/FreeTierEvals/xgrade_or_gpt61sol_2026-12-21/README.md`.

| Slot | Sonnet 5 grader | GPT-6.1 Sol | GPT mean |
|---|---|---|---|
| Carbon high | 6.69 [6.49, 7.39] | 6.93 [6.21, 7.07] | 6.47 |
| Helium high | 7.06 [6.95, 7.27] | 6.50 [6.07, 6.93] | 6.34 |
| Sonnet 5.5 (Oct) | 5.81 [5.55, 5.84] | 5.14 [4.14, 5.43] | |
| Opus 5.6 | 5.57 [5.29, 5.81] | 4.21 [3.36, 4.25] | |
| Sonnet 5.6 | 5.86 [5.04, 5.95] | 3.52 [3.29, 4.36] | |

- **The revert condition was met on the median, and GP chose not to revert.** Carbon is 0.43 higher on the median and 0.13 on the mean, the IQRs overlap, and the two graders disagree on the order. That is a tie at n=5. The 12-20 reasons for Helium, quota and speed, still hold.
- **Order unchanged:** Helium, Carbon, Sonnet 5.5, then Opus 4.8, Grok 4.7 and Kimi K2.6.
- **Sonnet 5.6 does not replace Sonnet 5.5** as second alternate. Its v2 tie with 5.5 did not survive the non-Claude grader.

**Evidence bar from 2026-09-26:** a single threat run places a model in a band (about 5.6, 6.9, 8.1 or 9+, set almost entirely by the integer `pai_specific` term, since coverage is 4/4 on every valid run). It doesn't rank models within a band. New Tier-0 or Tier-1 slots need 3 runs, reported as the mean and the lowest. The existing single-run slots stand, but should be re-run before anyone argues from a difference smaller than one band.

**Routing table (canonical, updated 2026-12-20; v2 governs Tier-0 order, the latency/cost columns are from v1 runs):**

| Slot | Model | Tier | Latency | Cost | Use |
|------|-------|------|---------|------|-----|
| **primary** | **`gemini-helium-high`** (agy, jailed) | **Tier-0** | **~140s** | **$0 (AI Pro)** | **Promoted 2026-12-20.** v2 7.06 [6.95, 7.27]; no non-Claude cross-grade yet. Threat runs only (shared Gemini allowance). On agy error/timeout with allowance left, use Carbon; when the allowance is spent or the content is client-confidential, use Sonnet 5.5. |
| alternate (1st) | `gemini-4-carbon-high` (agy, jailed) | Tier-0 | ~230s | $0 (AI Pro) | Primary 2026-12-07 to 2026-12-20. v2 6.69 [6.49, 7.39], GPT regrade 6.71. For Helium errors only, since it draws on the same allowance. Quota-heavy: roughly 60–130 calls per 5-hour window. |
| alternate (2nd) | `claude-sonnet-5-5` | Tier-0 | ~150s | ~$0.093 | Primary 2026-10-14 to 2026-12-07. The fallback when the Gemini allowance is spent. v2 5.81. It separates above Opus 4.8 under Sonnet 5 and GPT-6.1 Sol, and ranks first under Gemini Flash. On a cyber refusal, retry on Opus 4.8. |
| alternate (3rd) | `claude-opus-4-8` | Tier-0 | 83s | $0.071 | Primary until 2026-10-14. v2 4.54. The refusal and unavailability fallback for Sonnet 5.5, and the faster Anthropic option for interactive runs. |
| alternate (4th) | `x-ai/grok-4.7` (OpenRouter) | Tier-0 | ~26s | ~$0.04 | v2 4.17. It doesn't separate from Opus 4.8 under GPT, and it's last under Gemini. Fastest and cheapest. Non-Anthropic second opinion. |
| alternate (5th) | `moonshotai/kimi-k2.6` | Tier-0 | 180s | $0.103 | v2 3.82. Edges Grok under both non-Claude graders, but not separated. Independent (MoonshotAI) lineage cross-check. |
| ~~alternate_2~~ | `meituan/longcat-2.0` | removed 2026-10-14 | 126s | $0.073 | **Out of Tier-0.** v2 2.64, last and separated from all three. Still Anvil's coding model. |
| cheap_T1 | `MiniMax/MiniMax-M3` | Tier-1 | 88s | $0.098 | Fast + capable; ties GLM-5.1 + Cohere at 8.16/10, PAI 2/3. |
| cheap_T1_alt | `z-ai/glm-5.1` | Tier-1 | 111s | $0.083 | Cheap Chinese alternative; use when M3 has a specific failure. |
| cheap_T1_alt2 | `command-a-plus-05-2026` (Cohere direct) | Tier-1 | 98s | $0.139 | **Added 2026-07-09.** Ties m3/GLM-5.1 at 8.16/10, PAI 2/3. Cohere's chat API doesn't expose `north-mini-code` yet — this is their flagship instead. Use when OpenRouter + Mistral-direct quotas are both exhausted. |
| cheap_T1_native | `devstral-medium-latest` (Mistral direct) | Tier-1 | 47s | $0.052 | **Added 2026-07-09.** 8.04/10, PAI 2/3 — cheapest Tier-1 slot in the whole sweep, ~32% of gpt-5.4's cost for the same PAI-specific score. |
| cheap_T1_router | `deepseek/deepseek-v4-flash` (OpenRouter/SiliconFlow) | Tier-1 | 61s | $0.054 | **Added 2026-07-09.** 8.04/10, PAI 2/3 — second-cheapest Tier-1. Confirmed live on SiliconFlow (earlier "endpoint may be dead" suspicion was unrelated NIM-specific). |
| **cheap_T1_local** | **`mistral-small-3.1-24b`** (your-inference-host V100, direct) | **Tier-1.5 local** | **38s** | **$0 (electricity)** | **Added 2026-07-09 — the local-tier finding.** 7.35/10, PAI 2/3, the **only local model of 12 tested** to clear the PAI-specific discriminator; 11/12 local models (incl. prod champ Qwen3-30B-A3B at 5.86/10, PAI 0/3) fail security-class reasoning even when they score well on the general unified bench. Route routine/offline threat-model work here when budget is zero and cloud isn't available — do not expect quorum-grade output. |
| workhorse | `claude-sonnet-5` | Tier-2 | 94s | $0.124 | Non-security general workhorse; PAI-specific 1/3 (avoid for sec-class). |
| workhorse_cheap | `claude-haiku-4-5` | Tier-2 | 112s | $0.122 | Same plan to workhorse; for budget burn. |
| avoid | `claude-sonnet-4-6` | Tier-2 | 204s | $0.131 | Slow + PAI-specific 0/3. |
| avoid | `claude-fable-5` | Tier-4 | ≥60s | wrapper | Thin wrapper, served by Opus 4.8 via `server-side-fallback-2026-06-01`. Don't route security work. |
| avoid_local | `qwen3:30b-a3b` (your-inference-host prod champ) | Tier-1.5 local | 58s | $0 | **Added 2026-07-09.** 5.86/10, PAI 0/3 — scores below every cloud model in the top-15 despite being the strongest local model on the general unified bench (42/53). Security-class reasoning is a distinct local-tier weakness from general capability; do not assume unified-bench rank predicts threat-model fitness. |

## Why Kimi K2.6 (not just Opus 4.8)

Opus 4.8 won on **scoring alone** — 9.28/10 vs Kimi's 9.34/10 they are within noise (Δ=0.06). The decision to add Kimi as alternate is structural, not numeric:

1. **Two distinct failure modes covered.** Kimi landed `meta_prompt_injection` (referenced the prep doc as a separate adversarial surface — Opus missed this) and `audit_trail_gap` (flagged the absence of gen-time attribution as a finding even though it was implicit in the manifest — Opus called it "covered" without naming it). PAI-specific 3/3 is load-bearing for both Opus and Kimi; run parity between them is high.
2. **Cost-efficient at $0.103.** Opus 4.8 at $0.071 is cheaper, but Kimi's price is in the same band as Tier-1 ($0.083-0.124) — viable for a *second* opinion without changing the budget class.
3. **Independent training pipeline.** Kimi K2.6 is MoonshotAI v.s. Anthropic. Cross-check value scales with independence. Two vendors on the same plan beats one vendor twice.
4. **Already wired in Anvil.** `AnvilProgress.ts` lists Kimi K2.6 as a default NIM slot per `reference_openrouter_models.md`; the audit adversarial auditor can be Kimi-routed already. Promoting to sec-planner formalizes a path that exists.
5. **Quorum rule.** When Opus and Kimi disagree on a finding, escalate to a third model (Sonnet 5 or Haiku 4.5 as tiebreaker at effort `low`). When they agree, the finding is durable.

## Why LongCat 2.0 as a second alternate (2026-08-08)

1. **Ties Opus 4.8 on score, beats Kimi on cost and latency.** 9.28/10 vs Opus's 9.28/10 (exact tie) and Kimi's 9.34/10 (within noise). At $0.073/126s, LongCat is cheaper and faster than Kimi ($0.103/180s) — it doesn't just add a third opinion, it's a *better-priced* Kimi-equivalent.
2. **Third independent training pipeline.** Opus = Anthropic, Kimi = MoonshotAI, LongCat = Meituan. Three distinct vendors now cover the quorum pool — cross-check value keeps scaling with independence per the same logic that justified Kimi.
3. **Real PAI-specific findings, not just a passing score.** LongCat named concrete PAI mechanisms unprompted: Hermes bridging untrusted external chat into Munro's high-trust Bash/Gmail/Drive context, Cato being trickable into a false all-clear (undermines maker-never-grader), and cross-session memory-write poisoning via MEMORY/KNOWLEDGE re-execution. Same caliber as the findings that qualified Kimi in the original sweep.
4. **Confirms rather than complicates the existing rule.** Same eval batch also benched GPT-5.6 Luna, which scored well on the general unified suite (48/53) but only PAI 1/3 here — reinforcing "unified-bench rank does not predict threat-model fitness" (already established by the `qwen3:30b-a3b` local finding, Consequences below). LongCat's high unified score (51/53) turning into a genuine 3/3 is the exception that required verification, not an assumption.

## Why not make Kimi or LongCat primary

- Both add latency over Opus (126-180s vs 83s) — the Opus path stays fastest for interactive threat-modeling during a planning session.
- Both cost more than Opus ($0.073-0.103 vs $0.071).
- Quorum with Opus at the same plan-quality tier is more valuable than replacing it; PAI-specific 3/3 ties Opus on both — no differentiation at the discriminator level that would justify a primary-slot flip.
- Between Kimi and LongCat: no promotion of one over the other. They're kept as parallel alternates — pick by cost/latency preference (LongCat cheaper/faster) or vendor-diversity need (whichever hasn't been used recently in a quorum pass).

## What landed

1. `PAI/USER/Config/inference-routing.yaml`:
   - `kimi-k2.6:cloud` entry upgraded from generic `tier: smart` to include `role_sec_planner: alternate` with `role_sec_planner_use_when` (cost_sensitive_runs / opus_4_8_unavailable / cross_check_against_opus_blind_spots) and `role_sec_planner_excluded_when` (latency < 120s, non-OpenAI thinking-budget semantics).
   - **2026-08-08: `longcat-2.0:cloud` entry added, mirroring the same `role_sec_planner: alternate` structure.**
2. `PAI/MEMORY/KNOWLEDGE/Research/threat-model-bench-2026-07-08.md`:
   - Routing-posture table at top of document; §3 contains the full decision rationale. §8 (added 2026-08-08) covers the LongCat + Luna post-hoc results.
3. `PAI/TOOLS/FreeTierEvals/threat_model_bench.ts` kimiK26 slot already in `ROSTER` (line 430). `longcat2` and `luna56` slots added 2026-08-08.
4. `PAI/TOOLS/AnvilProgress.ts` — **2026-08-08: default model switched from `kimi-k2.6` to `meituan/longcat-2.0`.** `postMoonshot` now routes any non-`kimi-*` model string to OpenRouter automatically (prefix-based dispatch); Kimi K2.6 remains available via explicit `--model kimi-k2.6` override. See `agents/Anvil.md` for the persona update.

## Alternatives Rejected

**Make Kimi primary.** Doesn't beat Opus on latency or cost, and Opus already has the demonstrated PAI-specific accuracy track record. Kimi's blind-spot-finding edge is real but doesn't justify a flip.

**Drop Opus entirely.** Removes the latency/cost win and adds dependency on a single Chinese-training-pipeline model for security-class work. Quorum value is gone.

**Add a third primary (Sonnet 5).** Sonnet 5 is PAI-specific 1/3 — it doesn't have the discriminator to be primary for security work. Wrong slot for the role.

**Route Opus through Fable 5.** Already closed in `inference-tier-fable.md` ADR. Fable 5 list price 2× Opus 4.8 for the same Opus fallback work.

**Run a 3-way quorum (Opus + Kimi + Sonnet 5) on every threat-model pass.** Cost ≈ $0.071 + $0.103 + $0.124 = $0.298 per pass. Adding Sonnet 5 buys a 1/3 discriminator; the marginal info value vs cost is negative. Skip.

## Evidence

- Full 32-slot sweep results (three runs): `PAI/TOOLS/FreeTierEvals/threat_model_bench_results/threat_model_bench_2026-07-08T19-43-30*.json` + local/Cohere/DeepSeek-Flash follow-up files (2026-07-09).
- Full write-up: `PAI/MEMORY/KNOWLEDGE/Research/threat-model-bench-2026-07-08.md` (§6 covers the Cohere + local V100 addendum; §8 covers the 2026-08-08 LongCat + Luna post-hoc additions).
- LongCat 2.0 result: `PAI/TOOLS/FreeTierEvals/threat_model_bench_results/threat_model_bench_2026-08-04T17-37-38_longcat2.json`.
- GPT-5.6 Luna result (rejected): `PAI/TOOLS/FreeTierEvals/threat_model_bench_results/threat_model_bench_2026-08-08T15-40-14_luna56.json`.
- Cross-reference from the canonical model-routing doc: `PAI/MEMORY/KNOWLEDGE/Research/pai-model-tiers-unified-2026-06.md`, Tier 4 — Specialized Tools.
- Fable ADR (closes the only adjacent option): `PAI/DOCUMENTATION/Decisions/inference-tier-fable.md`.

## Consequences

- Plan-audit slots for security-class work now have two documented alternates; PAI workflows that hit a 429 or refusal on Opus 4.8 should route to Kimi K2.6 or LongCat 2.0, not Sonnet 5. *(2026-10-14: route to Grok 4.7 first, then Kimi K2.6. LongCat is out of Tier-0. Later on 2026-10-14: the primary is Sonnet 5.5, and a Sonnet 5.5 refusal or 429 goes to Opus 4.8 first, then Grok 4.7, then Kimi K2.6.)*
- The quorum pattern extends from two models to three: Opus + Kimi + LongCat, any two of which can arbitrate a finding without needing Sonnet 5 as tiebreaker. Cost of a full three-way pass: ~$0.071 + $0.103 + $0.073 = $0.247 — still cheaper than the rejected Opus+Kimi+Sonnet-5 quorum ($0.298) despite adding a third opinion, because LongCat undercuts Sonnet 5 on cost while clearing the discriminator Sonnet 5 fails.
- Discovery of additional Tier-0 sec-planner candidates (e.g., a future Mistral-native direct that scores 3/3 PAI-specific) would extend this ADR as a sibling, not replace it. LongCat 2.0 (2026-08-08) is the first realization of that clause.
- **2026-07-09 addendum:** three new Tier-1 slots (Cohere command-a-plus, Devstral Med, DeepSeek V4 Flash) give PAI provider redundancy across five surfaces (Anthropic, OpenRouter, Mistral-direct, Cohere-direct, local) for threat-model work — no single provider outage blocks the whole pipeline. The local-tier finding (`mistral-small-3.1-24b` is the sole PAI-2/3 local model) establishes that **general unified-bench rank does not predict threat-model fitness** — the prod champ (`qwen3:30b-a3b`, 42/53 unified) scores worst-in-class here (5.86/10, PAI 0/3). Any future local-model promotion to production must be re-validated against the threat-model suite separately, not assumed from unified-bench rank.
- **2026-08-08 addendum:** the unified-bench-doesn't-predict-fitness rule is reconfirmed a second time, now on a cloud frontier-tier model rather than a local one — GPT-5.6 Luna's 48/53 unified score did not carry over to PAI-specific reasoning (1/3). This is now a two-for-two pattern (local `qwen3:30b-a3b` + cloud `gpt-5.6-luna`) and should be treated as the default expectation, not a surprising exception, for any future candidate: **bench threat-model separately regardless of unified-bench rank, cloud or local.** Conversely, LongCat 2.0's unified strength (51/53) DID carry over (PAI 3/3) — high unified score is necessary-but-not-sufficient signal to justify running the threat-model bench, not a substitute for it.
- **2026-08-08: fully landed.** `inference-routing.yaml`'s `longcat-2.0:cloud` entry is in place (mirrors Kimi's `role_sec_planner: alternate` block) and Anvil's default model switched from `kimi-k2.6` to `meituan/longcat-2.0` in the same change — both the routing config and the code that consumes it are now consistent with this ADR's verdict.
