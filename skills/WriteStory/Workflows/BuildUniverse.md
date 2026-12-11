# BuildUniverse Workflow

Build the bible for a **shared episodic universe**: satire, a running bit, a comic strip, a sitcom-shaped world of standalone short pieces. This is the episodic counterpart to BuildBible. BuildBible plans one story that changes. BuildUniverse records a world that doesn't change, and keeps it consistent across dozens of pieces.

## When to use which

| Signal | Workflow |
|--------|----------|
| One story, a protagonist who changes, chapters, an ending | **BuildBible** |
| Many standalone pieces, recurring characters who never learn, running gags, a feed | **BuildUniverse** |

Characters keep a sacred flaw (see `StorrFramework.md`) as a **fixed comic trait**, never overcome. In an episodic universe, the flat arc is the joke.

## Output location

`${PAI_DIR}/USER/SKILLCUSTOMIZATIONS/WriteStory/Universes/<universe-slug>/bible.md`, plus an `assets/` folder for art and render scripts. That location is private. Bibles name drafts, sources, and community context that never belong in a public skill.

## Procedure

### Step 1: Gather what exists

Episodic universes usually start as a bit that already happened: a few posts, a logo, an inside joke. Collect every existing piece in posting order before inventing anything. **Build the bible from the instance, not from a blank template.**

### Step 2: Write the editorial lines first

Ask the writer, and record their answers verbatim:
1. **Real targets?** Are real companies, people, and outlets allowed, or fictional only (including thinly veiled stand-ins)?
2. **Rating?** Explicit, suggestive, or clean, and does it differ by edition (community chat vs public site)?
3. **Punch direction?** Who is never the butt of the joke?
4. **Private names?** Which handles or names must never appear?

These go at the top of the bible. Every later step answers to them.

### Step 3: Thesis and Laws

- **Thesis:** one sentence about what the universe says about its target.
- **Laws of the Universe:** 4–7 rules every piece obeys, for example "nothing changes" or "the person who was right is never rewarded." Laws are not gags. They never get used up.

### Step 4: Canon Ledger

One row per entity (character, company, product, outlet, venue), with its **exact** name, title, tagline, and fixed facts. Exact wording matters: continuity failures start with paraphrase. Add a **fixed artifacts** line for recurring props (file names, form numbers, dates, dollar figures).

**Naming rule:** invented names must be obviously fake: puns, absurdity, or a name that says what the thing does. Plausible startup names can collide with real companies.

### Step 5: Timeline and Open Threads

- **Timeline:** the pieces in order, grouped into seasons or arcs if any. Pieces are timeline entries, not child documents.
- **Open threads:** dangling setups a future piece can pay off. Fixed relationships (who resents whom) go in the ledger rows.

### Step 6: Running Gags (UCB game of the scene)

Each gag is a **game**: a pattern that can be heightened. Record the game in one line, its **last heighten** (the strongest use so far), and its use count. The only rule: a new use **heightens** the last one, or it stays out. A gag that can't be heightened is finished. The Laws from Step 3 aren't gags. They never wear out.

| Gag | The game | Last heighten | Uses |
|-----|----------|---------------|------|

### Step 7: Formats and Visual Kit

- **Formats:** each parody genre the universe uses, with its best length and why it lands. Image cards for phones: one joke, ≤ 40–60 words of body.
- **Visual kit** (if pieces are images): palette hex values, type, card styles, canvas size, marks per edition, the render pipeline and its gotchas, and where the build scripts live.

### Step 8: Reception Log and Lint Block

- **Reception log:** what landed, from real audience signal. Record what was liked, not who liked it.
- **Lint block:** a fenced ```` ```lint ```` JSON block holding the ledger names, each entity's owned traits, a deny list of real names, gag props, and per-format word limits. `Tools/UniverseLint.help.md` documents the shape. This is what makes the canon checkable by script instead of by a reviewer prompt.

### Step 9: Cold-Start Digest

A ≤ 600-word digest between `<!-- digest:start -->` and `<!-- digest:end -->`: thesis, laws, compressed canon, gags with their last heighten, and rules. Other models get this, not the whole bible, when they're brought in to pitch or punch up. One line of rules prevents most drift: *canon is backstory, not a checklist; traits stay with their owners; new names must be obvious puns.*

### Step 10: Smoke test

Give a cold model the digest and a one-line brief, then run `Tools/UniverseLint.ts` on what comes back. A FAIL means the ledger or the lint block is missing something. Fix the bible, not the prompt.

## Output

Report the bible path, the number of entities, laws, and gags, the open threads, and the smoke-test result. Offer **WritePiece** for the first new piece.
