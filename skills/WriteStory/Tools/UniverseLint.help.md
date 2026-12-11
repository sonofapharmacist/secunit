# UniverseLint

Deterministic checks of a draft against a universe bible. It replaces LLM critic passes for everything a script can check exactly. Judgment calls (does the headline land, does it punch up) stay with a person or one strong-model read.

## Usage

```bash
bun ~/.claude/skills/WriteStory/Tools/UniverseLint.ts <bible.md> <draft.txt> [--format card|brief|headline]
```

Exit codes: `0` no FAIL (WARNs may be present) · `1` at least one FAIL · `2` usage or config error.

## Checks

| Check | Level | What it catches |
|-------|-------|-----------------|
| `real-target` | FAIL | Any match from the bible's `deny` regex list (real companies, people, conferences, outlets) |
| `trait-owner` | FAIL | A trait phrase whose surrounding three sentences name a *different* entity and never its owner (one character's trait moved to another) |
| `length` | FAIL | Word count over the format's `maxWords` |
| `new-name` | WARN | Brand-shaped names not in the ledger (e.g. "Something AI", "X Labs"). A person decides whether each is obviously fake |
| `gag` | WARN | Each running-gag use, with its game and last heighten. A person decides whether this use heightens it |

## The bible's lint block

The bible holds one fenced block tagged `lint` containing JSON:

```json
{
  "entities": {
    "<Exact Name>": { "aliases": ["<short form>"], "traits": ["<phrase only this entity owns>"] }
  },
  "deny": ["<regex for a real name>"],
  "gags": {
    "<gag name>": { "game": "<the pattern, one line>", "props": ["<regex>"], "last": "<the last heighten>" }
  },
  "maxWords": { "card": 60, "brief": 300, "headline": 16 },
  "newNameSuffixes": ["AI", "Labs"]
}
```

Keep `traits` to short, distinctive phrases. Generic words cause false FAILs. `deny` lives in the private bible, never in this public skill.
