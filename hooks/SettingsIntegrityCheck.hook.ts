#!/usr/bin/env bun
/**
 * SettingsIntegrityCheck.hook.ts — SessionStart integrity guard
 *
 * Detects uncommitted changes to ~/.claude/settings.json at session start.
 * Mitigates the Miasma/Phantom Gyp class of attack: malicious npm postinstall
 * scripts inject SessionStart hooks into settings.json; this surfaces the diff
 * before any work begins so the user can investigate before proceeding.
 *
 * Also warns when API keys are in the session's environment. .bashrc stopped exporting them
 * (ISA 20261004-220059_shell-secret-exports); tools pull from passage via PAI/TOOLS/lib/secrets.ts.
 * A key showing up here means an export crept back, and every Bash-tool subprocess can read it.
 *
 * TRIGGER: SessionStart
 * OUTPUT:  console.log warning + diff if uncommitted changes detected; silent otherwise
 * DESIGN:  fail-open always — never block session start
 *
 * Incident response order if injection found:
 *   1. Disconnect from network
 *   2. Remove the injected hook entry
 *   3. Rotate credentials from a clean machine
 */

import { spawnSync } from "child_process";

const HOME = process.env.HOME ?? "";
const CLAUDE_DIR = `${HOME}/.claude`;

/**
 * Files whose changes must stay visible until GP commits them by hand. NightlySync's HELD list keeps the
 * same paths out of the 02:00 commit (SDR-security-pipeline F3), so tampering can't be laundered overnight.
 * All of hooks/: the old `hooks/*.hook.ts` glob missed .sh hooks and hooks/lib. The PAI/TOOLS files are what
 * the security inspectors import from outside hooks/. Keep this list and HELD in sync.
 */
export const SECURITY_PATHS = ["settings.json", "hooks", "PAI/USER/SECURITY", "PAI/TOOLS/Inference.ts", "PAI/TOOLS/AgyJail.ts", "PAI/TOOLS/lib/secrets.ts", "PAI/TOOLS/lib/tier-inference.ts"];

/**
 * Credential env var names that shouldn't be in a session. Exempt: Claude Code's own CLAUDE_CODE_* tokens, and the
 * Anthropic credential a backend wrapper (glm.sh, minimax*.sh, offline.sh) sets alongside ANTHROPIC_BASE_URL.
 */
export function leakedKeyNames(env: Record<string, string | undefined>): string[] {
  const backend = !!env.ANTHROPIC_BASE_URL?.trim();
  return Object.keys(env)
    .filter((k) => /_(API_KEY|TOKEN)$/.test(k) && env[k]?.trim())
    .filter((k) => !k.startsWith("CLAUDE_CODE_"))
    .filter((k) => !(backend && (k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN")))
    .sort();
}

function checkEnvKeys(): void {
  const names = leakedKeyNames(process.env);
  if (names.length === 0) return;
  console.log(`<system-reminder>
⚠️  SECURITY: API keys are in this session's environment: ${names.join(", ")}.
Every Bash-tool subprocess can read them. .bashrc is meant to export none (ISA 20261004-220059_shell-secret-exports).
Find the export (grep -n "_API_KEY\\|_TOKEN" ~/.bashrc ~/.profile ~/.config/environment.d/*) and remove it; tools pull keys via PAI/TOOLS/lib/secrets.ts.
</system-reminder>`);
}

function checkSettingsIntegrity(): void {
  const changed = spawnSync(
    "git",
    ["-C", CLAUDE_DIR, "status", "--porcelain", "--untracked-files=all", "--", ...SECURITY_PATHS],
    { stdio: "pipe", encoding: "utf-8" }
  );
  // git unavailable, not a repo, or clean — nothing to do
  if (changed.status !== 0 || !changed.stdout?.trim()) return;

  const result = spawnSync(
    "git",
    ["-C", CLAUDE_DIR, "diff", "HEAD", "--", "settings.json"],
    { stdio: "pipe", encoding: "utf-8" }
  );
  const stat = spawnSync("git", ["-C", CLAUDE_DIR, "diff", "HEAD", "--stat", "--", ...SECURITY_PATHS], { stdio: "pipe", encoding: "utf-8" });
  const diff = `Changed security files (staged or not; review the content, then commit them yourself):\n${changed.stdout.trim()}\n\n${(stat.stdout ?? "").trim()}\n\nsettings.json diff:\n${(result.stdout ?? "").trim().slice(0, 4000) || "(none)"}`;

  console.log(`<system-reminder>
⚠️  SECURITY: security files have uncommitted changes at session start.

This may indicate hook injection via a malicious npm package (Miasma/Phantom Gyp campaign).
Check for unrecognized entries under hooks.SessionStart in particular.

If you did NOT make these changes:
  1. Disconnect from network immediately
  2. Do NOT revoke tokens yet — malware may wipe ~/ on revocation
  3. Remove the injected hook entry from ~/.claude/settings.json
  4. Rotate all credentials from a CLEAN machine

Diff:
${diff}
</system-reminder>`);
}

if (import.meta.main) {
  try {
    // Consume stdin (session_id) — required by hook protocol
    try {
      await Bun.stdin.text();
    } catch {
      // stdin unavailable — continue
    }

    checkSettingsIntegrity();
    checkEnvKeys();
  } catch {
    // fail-open — never crash session start
  }

  process.exit(0);
}
