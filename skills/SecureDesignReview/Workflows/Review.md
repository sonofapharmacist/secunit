# Review Workflow

This is the full six-stage security design review. Input is a design doc, or the confirmed output of `Reconstruct.md`. For a **preliminary** SDR on a design that's still forming, run stages 1–3 and stop with a list of major threats and strategy questions.

Read `Method.md` before you start. Keep `Patterns.md` open during Stage 3.

## Setup

1. Find the review directory. Use `security-review/` next to the design doc in the project under review, unless SKILLCUSTOMIZATIONS sets another location. Never put it under `~/.claude`.
2. Run the vague-claims pass:
   ```bash
   bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts design <design.md>
   ```
   Each line it lists is a candidate question for Stage 2, not a finding.
3. Start `security-review/notes.md` for rough notes. The report grows from these notes.

## Stage 1: Study

- Read the whole design once to understand it. Don't analyze yet.
- Read it again with your security hat on. Note ideas and flag possible issues for later.
- Write down what the design is *for*. That's Question 1, and you'll need it to judge whether a risky part is actually necessary.

## Stage 2: Inquire

- Build a question list from your Stage 1 flags, the linter output, and the "questions designers forget" list in `Method.md`.
- Sort each question into one of four buckets:
  1. ask the designer before going further;
  2. look up yourself (code, peer systems, prior SDRs of dependencies);
  3. discuss in the review meeting;
  4. note in the report without discussion.
- Ask what the team worries about most.
- Look for things the doc leaves out. Stored data with no storage details is the classic case.
- **Bucket-1 questions go to the user now. Stop and wait for answers before Stage 3.** If you guess the answers, you'll build findings on your guesses. When the user can't answer, record your assumption as an "inferred" item under Assumptions and continue.

## Stage 3: Identify

Fill in this map in `notes.md`:

| Item | Record |
|---|---|
| Assets | What's valuable, and its worst case for C, I and A |
| Attack surfaces | Each entry point and its exposure: anonymous, authenticated, internal or local |
| Trust boundaries | Each boundary, which side is lower trust, and how authentication and authorization work at the crossing |
| Data flows | Sensitive data paths, especially any that pass near exposed surfaces |
| Interfaces | Who validates input, and which side owns which responsibility |
| Storage and comms | Encryption, backups, retention, deletion |

Then:

- Work inward from the most exposed surfaces toward the most valuable assets.
- Run STRIDE on each boundary crossing.
- Check the relevant `Patterns.md` questions and every anti-pattern.
- Separate the essential threat model (inherent to the idea) from risk this design adds.
- Note key protections the doc doesn't call out explicitly. These belong under "Security rests on".

## Stage 4: Collaborate

Present draft findings to the user (designer or owner) for discussion:

- Show findings as your perspective, with at least two options each.
- For each Must, include a one-line scenario showing how it would actually be exploited.
- Ask how they'd like long feedback delivered before sending a lot of it.
- Record each outcome as agreed, declined, or accepted-risk.
- For an accepted risk, get the reason and set a revisit trigger.
- The designer has the last word. Do not upgrade a declined finding into an accepted risk on their behalf.

If you're reviewing alone with no designer available, mark every finding `proposed` and say so in the Status line.

## Stage 5: Write

1. Write `security-review/SDR-<name>.md` from `ReportTemplate.md`.
   - Put the one-sentence verdict at the top.
   - Organize findings around the design changes they ask for, and attribute each to the part of the design it concerns.
   - Spend words in proportion to rank.
   - Suggest strategies, but don't do the design work yourself.
2. Lint until clean:
   ```bash
   bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts report security-review/SDR-<name>.md
   ```
   Errors block. For warnings, either fix them or say in the report why they don't apply.
3. Give the user:
   - the verdict;
   - the Must and Ought findings;
   - open questions;
   - the report path.

## Stage 6: Follow Up

Not done in this pass. Set the report's Status to `awaiting follow-up` if any finding is `agreed`. Closing the review is `FollowUp.md`.

## Done when

- The linter exits 0 on the report.
- Every bucket-1 question is either answered or recorded as an inferred assumption.
- The user has seen the findings and given outcomes, or the report states that the review was done without a designer.
