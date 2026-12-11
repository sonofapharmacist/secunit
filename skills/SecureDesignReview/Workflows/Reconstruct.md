# Reconstruct Workflow

Use this when there is no design document, which is the normal case for vibe-coded and legacy apps. Kohnfelder's advice: if there's no written design, sketch one yourself (even a block diagram) and review that. The output of this workflow stands in for the design doc and for the Inquire stage. Then run `Review.md`.

## Steps

1. **Pin the version.** Record the repo and commit (or the deploy). The reconstruction describes that exact version.

2. **Inventory from the code.** Read config, entry points, routes, infrastructure-as-code, dependency manifests and environment templates. Don't audit handler logic; you need the shape, not the bugs. Collect:
   - **Components:** processes, services, functions, workers, and the browser or mobile client.
   - **Entry points:** HTTP routes and their auth middleware, webhooks, queues, cron jobs, CLIs, admin panels, and LLM tool interfaces.
   - **Data stores:** databases, caches, buckets, local files and logs, plus what sensitive data each one holds.
   - **External services:** auth providers, payment, email, AI APIs, analytics, and which secrets each one uses.
   - **Secrets handling:** where secrets come from, and which component can read which secret.
   - **Deployment:** where each component runs and what's publicly reachable.

3. **Draw the trust boundaries.** Make a block diagram, in Mermaid or ASCII, with the boundaries drawn as dashed boxes. Label every edge with the data it carries and how it's authenticated.

4. **Label every claim.** Each statement in the reconstruction is either **observed** (with a `file:line` reference) or **inferred** (with your reasoning). Common inferences that often turn out wrong:
   - "this route is admin-only";
   - "this bucket is private";
   - "the client never sees X";
   - "RLS is enabled".

5. **List the gaps.** Note what the code can't tell you: intended users, data sensitivity, retention, threat expectations, and the "questions designers forget" in `Method.md`.

6. **Write the result.** Save `security-review/design-reconstructed.md` in the reviewed project, never under `~/.claude`. It holds:
   - Purpose (as inferred)
   - Components
   - Diagram
   - Interfaces
   - Data
   - Assumptions, with each one tagged observed or inferred
   - Gaps

7. **Stop and confirm.** Show the user the diagram, the inferred claims and the gaps, and ask them to confirm or correct each one. Don't rank findings on unconfirmed inferences. If nobody can confirm, carry the inferences into the report's Assumptions and mark them inferred.

8. Run `Review.md` with the reconstruction as the design doc. You can skip the Stage 1 first read, but not Stage 2's open questions.

## Gotchas

- Frontend code shows you what the app is trying to protect. Backend and database config shows what it actually enforces. Check the database's row-level policy settings and the storage bucket ACLs, not the UI's hidden buttons.
- An auth check in middleware only covers the routes that middleware is mounted on. List every route that isn't under it. That's Complete Mediation.
- AI features are interfaces. Ask what reaches the model, what tools the model can call, and whose authority those calls run with. That's Confused Deputy.
