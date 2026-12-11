# ReviewStories Workflow — Parallel User Story Validation

---

Fan out YAML user stories to parallel story agents and aggregate results. A story agent is a general-purpose agent (`Agent(subagent_type="general-purpose")`) that drives the **Interceptor** skill when `DISPLAY` is set, or Playwright MCP on a headless host.

## When to Use

- Validating that a web app meets user story requirements
- Running regression checks across multiple pages/flows
- Batch UI validation after deployment

## Trigger Words

"review stories", "run stories", "ui review", "validate stories", or referencing a `.yaml` story file

## Input

Either:
- **Specific file:** `Stories/HackerNews.yaml` (or full path)
- **All stories:** "all" — globs `Stories/*.yaml`

## Steps

### 1. Discover Stories

```
# Specific file
Read the specified .yaml file from skills/Browser/Stories/

# All stories
Glob: skills/Browser/Stories/*.yaml
```

### 2. Parse YAML

For each `.yaml` file:
- Extract `name`, `url`, and `stories[]` array
- Each story in the array becomes one story-agent dispatch

### 3. Fan Out to Parallel Story Agents

For each story, spawn one `general-purpose` agent with the Agent tool. Put all the Agent calls in a single message so they run in parallel.

Run at most 8 story agents per invocation. With more than 8 stories, batch them in groups of 8.

**Prompt template per story agent:**

```
You are validating a user story. Execute it and report results.

Story file: {file_name}
Base URL: {url}

story:
  name: "{story.name}"
  url: "{url}"
  steps:
{formatted_steps}
  assertions:
{formatted_assertions}

Browser: if DISPLAY is set, load Skill("Interceptor") and use it. Otherwise use the Playwright MCP tools (browser_navigate, browser_snapshot, browser_click, browser_take_screenshot).
Execute each step in order. Check each assertion against what the page actually shows. Take a screenshot when a step or assertion fails, and report its path.
Do not edit any files.
End your reply with exactly one RESULT: line in the format below.
```

### 4. Collect Results

After all story agents complete, parse each agent's output for the `RESULT:` sentinel line:

```
RESULT: PASS | Steps: N/M | Assertions: X/Y | Duration: Zs
RESULT: FAIL | Steps: N/M | Assertions: X/Y | Failed: "reason" | Duration: Zs
```

### 5. Aggregate Report

Produce a summary table:

```
## Story Review Results

| Story | File | Result | Steps | Assertions | Duration |
|-------|------|--------|-------|------------|----------|
| Front page loads | HackerNews.yaml | PASS | 1/1 | 2/2 | 8s |
| First story clickable | HackerNews.yaml | PASS | 2/2 | 1/1 | 12s |
| Login flow | ExampleApp.yaml | FAIL | 3/4 | 1/2 | 15s |

**Summary: 2/3 PASS | 1/3 FAIL**
```

For failed stories, include the screenshot paths from each story agent's report.

## Design Decisions

- **Parallel Agent calls, not TeamCreate.** Story agents are stateless parallel workers. Several `Agent(subagent_type="general-purpose")` calls in one message run in parallel without the overhead of coordinating a team.
- **No dedicated story-review agent.** This replaces the deprecated UIReviewer agent (archived 2026-12-10). The procedure lives in the prompt template above.
- **Stories as YAML text in prompt.** Avoids the agent needing to read the story file — reduces agent tool calls and speeds execution.
- **RESULT sentinel parsing.** Simple string parsing on the last line — no fragile JSON extraction from freeform agent output.
- **8-agent limit.** Matches PAI's parallel agent guidance and avoids resource contention.

## Error Handling

- If a YAML file fails to parse → report the parse error, skip that file
- If a story agent times out → mark that story as TIMEOUT in the summary
- If no RESULT sentinel found → mark as UNKNOWN and include raw agent output for debugging
