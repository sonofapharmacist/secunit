# FollowUp Workflow

This is Stage 6: confirm that the agreed changes happened, then sign off. If a miscommunication goes unconfirmed, it slips through.

## Steps

1. Load the report and list every finding with status `agreed` or `proposed`.

2. For each finding, look for evidence that it's resolved:
   - **Default:** the design doc now reflects the change. Cite the section.
   - **For major security changes, or when collaboration was rocky:** also check the implementation. Cite `file:line` or the commit, and read only enough to confirm the change exists. This is still not a code audit.

3. Update each finding's status:
   - **`resolved`** when there's evidence. Add a log entry naming it.
   - **Back to discussion** when it's not done. If the designer has now chosen not to do it, mark it `declined` and add it to **Recommendations Declined**, with the consequence written down.

4. Decide whether to sign off. You can sign off only when no finding is `proposed` or `agreed`. Open disagreements don't block sign-off, as long as they're recorded with both positions stated. Set `**Status:** signed off <YYYY-MM-DD>`.

5. Lint the report. The linter rejects a sign-off while findings are still open.
   ```bash
   bun ~/.claude/skills/SecureDesignReview/Tools/SdrLint.ts report <report>
   ```

6. Tell the user:
   - what was verified, and how;
   - anything still declined;
   - the accepted-risk triggers that a future change could set off.
