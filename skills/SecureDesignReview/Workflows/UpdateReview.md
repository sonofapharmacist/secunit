# UpdateReview Workflow

This is an incremental SDR for when the design has changed since the last review. Kohnfelder's point is that underestimating a "simple change" is a common invitation to disaster. For anything beyond a trivial change, the update is cheap compared with the risk it covers.

## Steps

1. **Load the prior report** and the design version it covers.

2. **Define the delta.** Diff the design doc versions. If there's no doc, diff the reconstruction against the code changes since the reviewed commit. List what changed, including any interfaces or data formats on the *other* side of a boundary that the change touches.

3. **Check accepted-risk triggers.** For every "Revisit if:" in the prior report, decide whether this change fires it. A fired trigger reopens that risk as a finding.

4. **Check "Security rests on".** Does the change weaken or bypass any listed protection? A new path to an asset that skips the existing check is the most common case. That's Complete Mediation.

5. **Run Review stages 2–5 on the delta only.** Pay closest attention to changes in or near security-critical areas, because small omitted details there have outsized impact.

6. **Update the report** rather than writing a new one, so it tells the whole story:
   - bump the version in "Design reviewed";
   - add new findings, continuing the F-numbering;
   - add any new accepted risks;
   - add a follow-up log entry: `<date>: update review for <change>; <n> new findings` or `no security impact`.

7. Lint the report:
   ```bash
   bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts report <report>
   ```

If the change has no security impact, say why in a single follow-up log line and bump the version. That still counts as a review.
