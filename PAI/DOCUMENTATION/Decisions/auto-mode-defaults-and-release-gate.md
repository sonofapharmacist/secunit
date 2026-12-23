# autoMode keeps Claude Code's defaults; releases ship defaults only

- **Status:** Accepted
- **Date:** 2026-12-22
- **Scope:** `settings.json` (`autoMode`), `PAI/TOOLS/lib/auto-mode-policy.ts`, `PAI/TOOLS/release.ts` (sanitize + gate), `PAI/install.sh` (merge repair), `PAI/TOOLS/ReleaseLeakTest.ts` (ISC-10)

## Context

Claude Code's auto mode classifier blocks data exfiltration by comparing a destination with the trust boundary in `autoMode.environment`. A custom list replaces the built-in one unless it includes the literal `"$defaults"`.

The `autoMode` block inherited from upstream had no `"$defaults"`, called `curl`, `git` and `wrangler` safe without limit, and listed the upstream author's GitHub account as trusted source control. `release.ts` copied the live block as is, so secunit v0.8.1 through v0.12.1 shipped it. `install.sh` only seeds `autoMode` when it is absent, so upgrading would never have fixed it.

## Decision

- **Live config:** both lists start with `"$defaults"`. Custom entries cover local file work and name only the principal's own hosts. No rule trusts a network tool without naming a destination.
- **Release:** `release.ts` replaces `autoMode` with `SHIPPED_AUTO_MODE` (defaults only). A deterministic gate fails the release if either staged `settings.json` differs.
- **Upgrade:** `install.sh` removes the exact strings those releases added, restores `"$defaults"` to any list it changed, and keeps every other entry.

## Consequences

- Shipping a new `autoMode` entry means editing `SHIPPED_AUTO_MODE`, so it gets reviewed.
- Some calls that used to pass may now be blocked or prompt. Fix that by naming the specific trusted host, not by allowing the tool.
- An installed user who doesn't rerun `install.sh` keeps the old block.

## Alternatives considered

- **Strip `autoMode` from releases.** The defaults would apply, but a user who later adds a list could drop them without noticing. Shipping `"$defaults"` shows the pattern.
- **Overwrite `autoMode` on upgrade.** Rejected: it would delete hosts the user chose to trust.
