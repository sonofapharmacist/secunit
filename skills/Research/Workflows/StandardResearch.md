# Standard Research Workflow

**Mode:** 6 different researcher types, 1 query each | **Timeout:** 2 minutes

## 🚨 CRITICAL: URL Verification Required

**BEFORE delivering any research results with URLs:**
1. Verify EVERY URL using WebFetch or curl
2. Confirm the content matches what you're citing
3. NEVER include unverified URLs - research agents HALLUCINATE URLs
4. A single broken link is a CATASTROPHIC FAILURE

See `SKILL.md` for full URL Verification Protocol.

## When to Use

- Default mode for most research requests
- User says "do research" or "research this"
- Need multiple perspectives quickly

## Workflow

### Step 1: Craft One Query Per Researcher

Create ONE focused query optimized for each researcher's strengths:
- **Claude**: Academic depth, detailed analysis, scholarly sources
- **Gemini**: Multi-perspective synthesis, cross-domain connections
- **Grok**: Contrarian, fact-based perspective; long-term truth over short-term trend; social/political nuance
- **agy**: Real browser fetch (handles JS-rendered pages, HN, social; never Reddit URLs, which are paste-only); Google Search native; subscription-backed zero marginal cost
- **hermes (DeepSeek)**: Training-knowledge perspective (no live web); different training distribution — Chinese tech ecosystem, non-Western sourcing, geopolitical framing; zero marginal cost via Nous Portal free tier

### Step 2: Launch 5 Researchers in Parallel

**SINGLE message with 3 Task calls + 2 background Bash calls.** Families: Claude, Gemini (GeminiResearcher runs jailed agy search), xAI (GrokResearcher runs Grok 4.7 via OpenRouter), Google again via the direct agy browser-fetch leg, and DeepSeek via hermes. PerplexityResearcher was dropped 2026-09-26: it was a Claude persona with no Perplexity backend, and Sonar pricing wasn't justified for this leg.

```typescript
Task({
  subagent_type: "ClaudeResearcher",
  description: "[topic] analysis",
  prompt: "Do ONE search for: [query optimized for depth/analysis]. Tag each finding with confidence: [HIGH], [MED], or [LOW]. Return findings immediately."
})

Task({
  subagent_type: "GeminiResearcher",
  description: "[topic] perspectives",
  prompt: "Do ONE search for: [query optimized for breadth/perspectives]. Tag each finding with confidence: [HIGH], [MED], or [LOW]. Return findings immediately."
})

Task({
  subagent_type: "GrokResearcher",
  description: "[topic] contrarian take",
  prompt: "Do ONE search for: [query optimized for contrarian/long-term-truth angle]. Prefer counter-consensus signal and durable facts over trending narrative. Tag each finding with confidence: [HIGH], [MED], or [LOW]. Return findings immediately."
})
```

```bash
# In the same parallel message — agy + hermes via background Bash (fire both)
Bash({
  command: "bun ~/.claude/PAI/TOOLS/Inference.ts --backend antigravity standard \"[query optimized for Google Search + real browser fetch, especially JS-rendered pages]\" > /tmp/agy_research.txt 2>&1",
  run_in_background: true
})

Bash({
  command: "hermes -z \"[query optimized for DeepSeek — esp. Chinese tech ecosystem, geopolitical, supply chain, or any topic where non-Western training distribution adds signal]\" > /tmp/hermes_research.txt 2>&1",
  run_in_background: true
})
```

**Each researcher:**
- Gets ONE query
- Does ONE search
- Returns immediately

**After all 4 Task agents return**, read agy + hermes results:
```bash
cat /tmp/agy_research.txt
cat /tmp/hermes_research.txt
```

**Note on hermes/DeepSeek:** Training-knowledge only (no live web retrieval). Weight it as a second opinion on facts and framing, not as a source of current events. Most signal on technical concepts, geopolitics, and non-Western technology coverage.

### Step 3: Cross-Check Synthesis

Combine the two perspectives **with confidence scoring and conflict detection:**

1. **Cross-reference findings:** Where both agents report the same fact → tag `[HIGH]`
2. **Flag unique findings:** Findings from only one agent → tag `[MED]`
3. **Detect contradictions:** Where agents disagree → tag `[CONFLICT]` with both sides
4. **Quantitative check:** Any number cited by one agent — did the other agent's sources confirm it?

This adds ~2-3 seconds to synthesis (reading both results with conflict lens) — well within the <5s budget.

### Step 4: Parallel URL Verification

Agents now self-verify URLs before returning. For any remaining unverified URLs, batch-verify in parallel:

```bash
# Parallel URL check (not sequential)
for url in "${urls[@]}"; do curl -s -o /dev/null -w "%{http_code} $url\n" -L "$url" & done; wait
```

**If URL fails:** Remove it. If the finding was `[HIGH]` based on cross-reference, downgrade to `[MED]`.

### Step 5: Return Results

```markdown
📋 SUMMARY: Research on [topic]
🔍 ANALYSIS: [Key findings with confidence tags: [HIGH] [MED] [LOW] [CONFLICT]]
⚡ ACTIONS: 2 researchers × 1 query each + cross-check synthesis
✅ RESULTS: [Synthesized answer]
📊 STATUS: Standard mode - 2 agents, cross-checked
📁 CAPTURE: [Key verified facts]
➡️ NEXT: [Suggest extensive if CONFLICT items need resolution]
📖 STORY EXPLANATION: [5-8 numbered points]
🎯 COMPLETED: Research on [topic] complete
```

## Speed Target

~15-30 seconds for results
