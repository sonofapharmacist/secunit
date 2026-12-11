# SDR Report Template

Kohnfelder writes SDR reports as narrative rather than filling in a form. This template keeps the narrative but gives every finding a fixed set of labeled fields, so that `Tools/SdrLint.ts report` can check that nothing is missing. The headings and field labels are what the linter reads, so keep them as written. Everything else is prose.

```markdown
# SDR: <system name>

**Design reviewed:** <doc path or "reconstructed from <repo>@<commit>">, version <x>
**Reviewer:** <name>  **Designer(s):** <names>  **Date:** <YYYY-MM-DD>
**Status:** in review | awaiting follow-up | signed off <YYYY-MM-DD>

**Verdict:** <one sentence: secure as is / secure, with suggested improvements / concerns, with recommendations>

## Scope
What's in, what's out, and what's assumed to be secured elsewhere (and by whom).

## Assumptions
The assumptions this review depends on, numbered A1, A2, …. Mark any that are inferred rather than confirmed.

## Security rests on
The protections the design's security depends on. List them even when there are no findings, so nobody removes them later.

## Findings

### F1 [Must] <short title naming the design change>
- **Where:** <design section, component or interface>
- **Threat:** <STRIDE letter(s)>: <the concrete attack scenario>
- **Why it matters:** <the asset and the consequence>
- **Options:** (1) … (2) …
- **Status:** proposed | agreed | declined | accepted-risk | resolved

### F2 [Ought] …

## Accepted risks
- <risk>: why it's tolerable. **Revisit if:** <trigger>

## Recommendations Declined
- F<n>: what was recommended, why, the consequence of not doing it, and the designer's position.

## Other remarks (non-security)
Optional. Be deferential here and don't nitpick.

## Follow-up log
- <YYYY-MM-DD>: F1 resolved, verified in <doc section or commit>.
```

## Rules the linter enforces

**Report level:**
- The report has a `**Verdict:**` line and the sections Scope, Assumptions, Security rests on, and Findings.
- If there are no findings, "Security rests on" lists at least one protection.

**Finding level:**
- Every finding has a rank (`[Must]`, `[Ought]` or `[Should]`) and the fields Where, Threat (with a STRIDE category), Why it matters, Options and Status.
- Every Must or Ought finding has at least two options. This is a warning, not an error.
- A declined finding appears under Recommendations Declined.

**Accepted risk:**
- An accepted-risk finding, and every bullet under Accepted risks, has a **Revisit if:** trigger.

**Sign-off:**
- A signed-off report has no finding still marked proposed or agreed.

**Proportion:**
- The average Should finding is no longer than the average Must. This is a warning only.

STRIDE letters: S = Spoofing, T = Tampering, R = Repudiation, I = Information disclosure, D = Denial of service, E = Elevation of privilege.
