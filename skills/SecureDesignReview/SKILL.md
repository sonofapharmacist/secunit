---
name: SecureDesignReview
description: "Security design review (SDR) of a software design before or after it's built, following Loren Kohnfelder's six-stage method from Designing Secure Software (2022): Study, Inquire, Identify, Collaborate, Write, Follow Up. Works from a design doc, or reconstructs the design from a codebase when no doc exists (the usual case for vibe-coded apps). Produces a narrative assessment report with a one-line verdict, Must/Ought/Should findings tied to design locations and STRIDE threats, accepted risks with revisit triggers, and a Recommendations Declined section; Tools/SdrLint.ts checks the report's structure and flags vague security claims in design docs. USE WHEN security design review, SDR, design review with security hat, review this architecture for security, threat model this design, is this design secure, review design doc, secure-by-design check, Kohnfelder, before we build this, incremental SDR, follow up on SDR, sign off design. NOT FOR code-level vulnerability scanning or pentesting (use app-security-assessment), stress-testing arguments or strategies (use RedTeam), benchmarking local models on threat modeling (use ThreatModel)."
effort: high
---

## Customization

**Before executing, check for user customizations at:**
`~/.claude/PAI/USER/SKILLCUSTOMIZATIONS/SecureDesignReview/`

If this directory exists, load and apply any PREFERENCES.md, configurations, or resources found there. These override default behavior. If the directory does not exist, proceed with skill defaults.


# SecureDesignReview

A security design review looks at a design through a threat lens, before implementation makes changes expensive. The reviewer's job is to help the designer see threats and consequences and to offer options. The designer owns the design and gets the last word; the reviewer records what was agreed, what was declined, and why.

The method comes from Loren Kohnfelder, *Designing Secure Software* (No Starch, 2022), chapters 6–7 and the Appendix D cheat sheets.

## Workflow Routing

**When executing a workflow, output this notification directly:**

```
Running the **WorkflowName** workflow in the **SecureDesignReview** skill to ACTION...
```

| Workflow | Trigger | File |
|----------|---------|------|
| **Review** | "review this design", "SDR", "is this design secure", design doc supplied | `Workflows/Review.md` |
| **Reconstruct** | no design doc; "review the architecture of this repo/app" | `Workflows/Reconstruct.md`, then Review |
| **UpdateReview** | "the design changed", "re-review", a prior report exists | `Workflows/UpdateReview.md` |
| **FollowUp** | "did they fix it", "sign off", "close the SDR" | `Workflows/FollowUp.md` |

A **preliminary** SDR (the design is still gelling) is the Review workflow run lightly: Stages 1–3 only, plus a short list of the major threats and strategy questions. Don't rank findings yet.

## Context Files

- `Method.md`: the Four Questions as the review spine, where to dig, the essential threat model, how to record accepted risk, privacy, and tone.
- `Patterns.md`: the 15 secure design patterns, 4 anti-patterns and structural mitigations, each phrased as review questions.
- `ReportTemplate.md`: the report skeleton that `SdrLint.ts` checks.

## Tool

```bash
bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts report <report.md>   # structure check; exit 1 on errors
bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts design <design.md>   # lists vague security claims to ask about
```

The linter checks form, not judgment. A passing report can still be a bad review.

## Examples

**Example 1: design doc in hand**
```
User: "SDR this design doc before we start building" (attaches docs/design.md)
→ Review workflow: SdrLint design pass → Study twice → Inquire list → Identify (surfaces → boundaries → assets)
→ Collaborate: findings shown to the user as options, not mandates
→ Write report beside the design doc → SdrLint report passes
→ User gets: verdict line, ranked findings, open questions for the designer
```

**Example 2: vibe-coded app, no doc**
```
User: "review the security design of this repo"
→ Reconstruct: inventory components, interfaces, stores, flows and trust boundaries from code; mark every claim "inferred"
→ User confirms or corrects the reconstructed design (it stands in for the Inquire stage)
→ Review workflow on the confirmed design
```

**Example 3: design changed after sign-off**
```
User: "we added a Redis cache for session data, re-review"
→ UpdateReview: review the delta only, check the old report's accepted-risk triggers, append to the report, bump the version it covers
```

## Gotchas

- **Never write a client's design or report into `~/.claude`.** It syncs to other machines. Reports go beside the design doc in the reviewed project (default `security-review/SDR-<name>.md`), unless SKILLCUSTOMIZATIONS says otherwise.
- **This is not a code audit.** If you start reading request handlers for injection bugs, you've left the SDR. Note "implementation check needed" and route that to a code-review or assessment skill.
- **Reconstructed designs are guesses.** Every inferred trust boundary or data flow must be confirmed by someone who knows the system before you rank findings on it. Otherwise you're reviewing your own misunderstanding.
- **Don't write the fix.** Give the threat, why it matters, and two or more options. Designing the remedy takes ownership away from the designer, and they'll implement something they don't understand.
- **Over-securing is a failure too.** Kohnfelder's concrete house with no windows: nobody lives in it. Every Must needs a concrete attack scenario, not a principle.
- **"Looks good" is not a report.** A clean verdict still names the protections security depends on, so nobody removes them later.
- **Unstated risk acceptance is a finding.** If the design leaves a threat unmitigated without saying so, flag it to confirm it's intentional, and record a revisit trigger.
- **Tone is part of the deliverable.** Treat findings as teaching opportunities, open with a genuine positive, and ask before dumping 40 bullets on someone.
