# WritePiece Workflow

Write one short piece (a headline, brief, parody document, or image card) inside a universe built by **BuildUniverse**. Quality comes from **volume, then selection**, the way a satire writers' room works. It doesn't come from layers of review prompts.

**Prerequisite:** the bible at `${PAI_DIR}/USER/SKILLCUSTOMIZATIONS/WriteStory/Universes/<slug>/bible.md`. Read it first. If there isn't one, run **BuildUniverse**.

## Step 1: Writers' room

Pitch **15–20 headlines**, each a complete joke on its own. Aim each one at an institution up the power gradient, keep it to one situation and one or two characters, and treat the canon as backstory, not a checklist.

For range, bring in other models as punch-up writers. Give each one the bible's digest and ask for ten headlines:

```bash
D=$(sed -n '/digest:start/,/digest:end/p' bible.md | grep -v 'digest:')
bun ${PAI_DIR}/TOOLS/Inference.ts --backend <backend> [--model <model>] "$D" "Pitch 10 headlines for <angle>. One joke each."
```

Different model families find different jokes. Curate down to the strongest 10–15, then **the writer picks**, or the audience does (post the shortlist and let reactions vote). Running gags follow UCB's game of the scene: a callback has to **heighten** the gag's last use recorded in the bible, or it stays out.

## Step 2: Draft

Write the picked headline into its format in the bible's house voice, as a perfect genre imitation with one detail off. One joke. Keep to the format's length limit.

## Step 3: Lint, then one read

```bash
bun ~/.claude/skills/WriteStory/Tools/UniverseLint.ts bible.md draft.txt --format <card|brief|headline>
```

Fix every **FAIL** (real names, a trait on the wrong character, length). For each **WARN**, decide: is a new name obviously fake, and does a gag use actually heighten? Then do **one** read, by the writer or one strong model that has the full bible: does the headline land alone, does it punch up, does the rating fit the edition? That's the whole gate.

## Step 4: Ship and update the bible

Render image formats and **look at the result** (overlap, clipping, missing glyphs). After shipping, update the bible: timeline entry, any new entities and traits (in the ledger and the `lint` block), the gag's new last heighten, and opened or closed threads. Add audience reaction to the reception log when it arrives.
