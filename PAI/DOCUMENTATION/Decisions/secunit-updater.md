# secunit updates compare files with what past releases shipped

- **Status:** Accepted
- **Date:** 2026-12-22
- **Scope:** `PAI/install.sh`, `PAI/TOOLS/SecunitUpdate.ts`, `PAI/TOOLS/SecunitManifest.ts`, `PAI/TOOLS/lib/secunit-update/`, `PAI/TOOLS/release.ts` (manifest and its gate), `PAI/GitHub/workflows/updater.yml`

## Context

Rerunning `install.sh` never updated code: it skipped `hooks/`, `PAI/` and `skills/` when they existed, but still showed the new version. It also replaced the user's hooks and status line, and overwrote the only settings backup on every run.

## Decision

- Each release carries `secunit-manifest.json`: the hash and class of every file, plus every hash earlier releases shipped at each path. `release.ts` builds it last, and a gate fails the release if it doesn't match the staged files or misses the last published version.
- An installed file that matches any past release is unedited, so it is replaced or removed. Anything else is the user's and stays. If the release changed it too, the user is told, and the new copy is saved with the backup. Files that decide whether a tool call is allowed are listed separately.
- `settings.json` is merged value by value with the same rule. `permissions`, `model` and `theme` are never touched.
- New files are staged first, then swapped in one rename at a time under a journal. A failure restores the old version. A killed run is undone by the next one. `--rollback` undoes the last update.
- The code runs from the user's clone with Bun built-ins only, so the command that v0.8.1 users already have works.

This replaces the exact-string `autoMode` repair in `install.sh` described in `auto-mode-defaults-and-release-gate.md`. The manifest history covers those strings.

## Consequences

- `release-history.json` must gain an entry after every release. `release.ts` does this after a push. If it's lost, `SecunitManifest.ts history <clone>` rebuilds it from tags.
- `release.ts --force-snapshot` would erase the tags and break `git pull` for every user. Don't use it without a migration plan.
- A user who edited a security hook keeps their version, without our fix, until they merge it. This was a deliberate choice, and the updater says so loudly.
- Hashes and paths are stored in separate lists. Side by side, TruffleHog reads a hash after a path like `token.ts` as a credential.

## Alternatives considered

- **Overwrite everything and keep a backup.** Rejected: it breaks a working setup and leaves the user to repair it.
- **Make `~/.claude` a git checkout.** Rejected: it mixes private data with a public remote.
