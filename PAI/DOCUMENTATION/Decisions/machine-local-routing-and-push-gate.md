---
name: machine-local-routing-and-push-gate
title: "Per-machine local model servers, and one push gate for every machine"
date: 2026-12-22
status: complete
detected: manual
change: "PAI_CONFIG.yaml can name a local model server per hostname. NightlySync is the sync command on every machine, and a tracked pre-push hook scans outgoing commits. LoadContext reports a failed or overdue sync."
---

## Decision

**Routing.** `ollama.machines.<hostname>` in `PAI_CONFIG.yaml` names the local server that machine uses: URL, model, key name and trusted certificate. Machines without an entry keep `base_url`. A server that doesn't answer a health check in 2 seconds counts as unavailable, and the caller's cloud fallback runs.

**Sync.** `PAI/TOOLS/NightlySync.ts` commits, rebases and pushes. It's scheduled where the SSH key allows unattended use, and run by hand elsewhere. Session start says when a sync failed or is more than two days old. The first run on a machine turns on `.githooks/pre-push`, so manual pushes are gated too. The hook runs gitleaks with `.gitleaks-push.toml` over the outgoing commits, checks for leftover conflict markers, and blocks the push if the scan can't run.

**Held for review.** `settings.json`, hook entry points, hook tests and security config are never committed automatically. The sync prints what it held.

**Less churn.** Generated architecture files are rewritten only when more than their timestamp changes. Append-only result logs merge by keeping both sides' lines.

## Alternatives Rejected

- **An unsynced per-machine config file.** It's easy to lose and invisible from the other machine. A hostname key keeps everything in one reviewed file.
- **An environment variable per machine.** Hooks and scheduled jobs don't reliably inherit shell settings.
- **Skipping certificate checks for a self-signed server.** Trusting the one certificate costs one file, and a different certificate is refused.
- **A server-side gate only.** It would reject a secret after it had left the machine.

## Consequences

- A false alarm blocks the push until someone adds a narrow rule. That is deliberate.
- A real conflict in the same file still needs a person. The sync stops and leaves both versions intact.
- The secret scan looks for credentials. It doesn't recognize confidential business content.
