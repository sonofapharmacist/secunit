#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Install target. PAI_INSTALL_ROOT redirects the whole install to a scratch directory so
# the installer can be smoke-tested without touching a real ~/.claude. Unset (the normal
# case) behaves exactly as before. Only the root is redirected — the ".claude" suffix is
# always appended, so a test run lands at $PAI_INSTALL_ROOT/.claude and nothing else moves.
CLAUDE_DIR="${PAI_INSTALL_ROOT:-$HOME}/.claude"

# bash install.sh              install, or update an existing install
# bash install.sh --check      show what would change, write nothing
# bash install.sh --rollback   undo the last update
MODE="${1:-}"
case "$MODE" in
  ""|--yes|--check|--rollback) ;;
  *) echo "Usage: bash install.sh [--check | --rollback | --yes]" >&2; exit 2 ;;
esac

# Package-manager installs need root. Use sudo if present and we're not already root;
# otherwise run bare (covers containers/CI, which are commonly root with no sudo binary).
SUDO=""
if [ "$(id -u)" -ne 0 ] && command -v sudo &>/dev/null; then
  SUDO="sudo"
fi

echo ""
echo "═══ secunit install ══════════════════════════════"
echo ""

# 1. Bun
if ! command -v bun &>/dev/null; then
  echo "Installing bun..."
  curl -fsSL https://bun.sh/install | bash
  export PATH="$HOME/.bun/bin:$PATH"
fi

UPDATER="${REPO_ROOT}/PAI/TOOLS/SecunitUpdate.ts"
if [ "$MODE" = "--check" ] || [ "$MODE" = "--rollback" ]; then
  exec bun "$UPDATER" --source "$REPO_ROOT" --root "$CLAUDE_DIR" "$MODE"
fi
mkdir -p "$CLAUDE_DIR"

# 1b. System tools PAI's hooks and skills shell out to.
# jq/rtk are hard dependencies (hooks/ContextReduction.hook.sh fails open — silently
# skips its rewrite — if either is missing). rg/fd/bat are CLAUDE.md tool preferences,
# not hook-enforced, but installed here so a fresh machine matches the documented
# experience instead of silently falling back to slower builtins.
#
# Opt out with SECUNIT_SKIP_TOOLS=1 (checked first, no prompt either way — for CI/
# scripted installs), or by answering "n" at the interactive prompt below (only
# shown when stdin is a TTY, so piped/sourced/non-interactive runs never hang).
echo ""
echo "── System tools ──"
echo "install.sh can install these system tools if missing:"
echo "  rtk   — Rust Token Killer, rewrites noisy Bash output (git log, ls, grep) to"
echo "          cut tokens spent on tool-call results. Without it: hooks/ContextReduction.hook.sh"
echo "          silently no-ops — Bash output goes into context uncompressed."
echo "  jq    — JSON parsing used by hooks/ContextReduction.hook.sh and others. Without"
echo "          it: same hook no-op as above (rtk needs jq to parse the hook payload)."
echo "  rg    — ripgrep, CLAUDE.md's preferred grep for Bash-issued commands. Without"
echo "          it: falls back to grep -E, functionally fine, just slower on large trees."
echo "  fd    — CLAUDE.md's preferred find for Bash-issued commands. Without it: falls"
echo "          back to find, functionally fine, just slower and less ergonomic."
echo "  bat   — CLAUDE.md's preferred cat for Bash-issued commands. Without it: falls"
echo "          back to plain cat, loses syntax highlighting only."
echo ""

INSTALL_TOOLS=1
if [ -n "${SECUNIT_SKIP_TOOLS:-}" ]; then
  INSTALL_TOOLS=0
  echo "SECUNIT_SKIP_TOOLS set — skipping system tool install."
elif [ -t 0 ]; then
  read -r -p "Install these tools now? [Y/n] " REPLY
  case "$REPLY" in
    [nN]*) INSTALL_TOOLS=0 ;;
  esac
fi

if [ "$INSTALL_TOOLS" -eq 0 ]; then
  echo "Skipped. PAI will still work — degraded as noted above wherever a skipped tool is used."
else
echo "Checking system tools..."

# rtk — official installer, no sudo, matches the bun pattern above.
if ! command -v rtk &>/dev/null; then
  echo "Installing rtk..."
  curl -fsSL https://raw.githubusercontent.com/rtk-ai/rtk/refs/heads/master/install.sh | sh
  export PATH="$HOME/.local/bin:$PATH"
fi

# jq/ripgrep/fd/bat — package-manager installed. Detect apt/brew/dnf/pacman; skip with
# a warning on anything else rather than guessing at a package name.
MISSING_PKG_TOOLS=()
command -v jq &>/dev/null || MISSING_PKG_TOOLS+=("jq")
command -v rg &>/dev/null || MISSING_PKG_TOOLS+=("rg")
if ! command -v fd &>/dev/null && ! command -v fdfind &>/dev/null; then
  MISSING_PKG_TOOLS+=("fd")
fi
command -v bat &>/dev/null || command -v batcat &>/dev/null || MISSING_PKG_TOOLS+=("bat")

if [ "${#MISSING_PKG_TOOLS[@]}" -gt 0 ]; then
  echo "Installing missing tools: ${MISSING_PKG_TOOLS[*]}"
  if command -v apt-get &>/dev/null; then
    # Package names diverge from binary names on Debian/Ubuntu: fd -> fd-find (binary
    # is fdfind), bat stays bat. Build the apt package list from the missing-tool list.
    APT_PKGS=()
    for t in "${MISSING_PKG_TOOLS[@]}"; do
      case "$t" in
        rg) APT_PKGS+=("ripgrep") ;;
        fd) APT_PKGS+=("fd-find") ;;
        *) APT_PKGS+=("$t") ;;
      esac
    done
    $SUDO apt-get update -qq && $SUDO apt-get install -y -qq "${APT_PKGS[@]}"
  elif command -v brew &>/dev/null; then
    BREW_PKGS=()
    for t in "${MISSING_PKG_TOOLS[@]}"; do
      case "$t" in
        rg) BREW_PKGS+=("ripgrep") ;;
        *) BREW_PKGS+=("$t") ;;
      esac
    done
    brew install "${BREW_PKGS[@]}"
  elif command -v dnf &>/dev/null; then
    DNF_PKGS=()
    for t in "${MISSING_PKG_TOOLS[@]}"; do
      case "$t" in
        rg) DNF_PKGS+=("ripgrep") ;;
        *) DNF_PKGS+=("$t") ;;
      esac
    done
    $SUDO dnf install -y "${DNF_PKGS[@]}"
  elif command -v pacman &>/dev/null; then
    PACMAN_PKGS=()
    for t in "${MISSING_PKG_TOOLS[@]}"; do
      case "$t" in
        rg) PACMAN_PKGS+=("ripgrep") ;;
        *) PACMAN_PKGS+=("$t") ;;
      esac
    done
    $SUDO pacman -Sy --noconfirm "${PACMAN_PKGS[@]}"
  else
    echo "⚠ No known package manager (apt/brew/dnf/pacman) found."
    echo "  Install these manually for full functionality: ${MISSING_PKG_TOOLS[*]}"
  fi

  # Debian/Ubuntu installs fd-find's binary as fdfind, not fd — symlink it so PAI's
  # `fd` references resolve without every caller needing to know the rename.
  if ! command -v fd &>/dev/null && command -v fdfind &>/dev/null; then
    mkdir -p "$HOME/.local/bin"
    ln -sf "$(command -v fdfind)" "$HOME/.local/bin/fd"
    export PATH="$HOME/.local/bin:$PATH"
    echo "✓ fdfind → ~/.local/bin/fd (symlink)"
  fi
fi

echo "✓ System tools: $(command -v rtk &>/dev/null && echo -n 'rtk ')$(command -v jq &>/dev/null && echo -n 'jq ')$(command -v rg &>/dev/null && echo -n 'rg ')$( (command -v fd || command -v fdfind) &>/dev/null && echo -n 'fd ')$( (command -v bat || command -v batcat) &>/dev/null && echo -n 'bat')"
fi

# 2. Files, settings and dependencies.
#
# The updater compares every installed file with what past releases shipped. Files nobody edited are
# replaced, edited ones are kept, and everything it touches is backed up first. settings.json is merged
# value by value, so your own hooks, status line and env stay. See PAI/TOOLS/SecunitUpdate.ts.
# It stops here on any failure (set -e), with the previous version still in place.
echo ""
echo "── Files and settings ──"
SETTINGS_DEST="${CLAUDE_DIR}/settings.json"
if [ "$MODE" = "--yes" ]; then
  bun "$UPDATER" --source "$REPO_ROOT" --root "$CLAUDE_DIR" --yes
else
  bun "$UPDATER" --source "$REPO_ROOT" --root "$CLAUDE_DIR"
fi

# 4b. Whetstone: a headless reader for one public web page (optional; Linux x86_64 only).
# PAI/TOOLS/Whetstone.ts is the launcher. The fetcher ships at PAI/TOOLS/whetstone/. This step
# downloads curl-impersonate (pinned by sha256 in scripts/install-curl-impersonate.ts; the download
# fails on a mismatch) and puts a `whetstone` shim on PATH. Skip with SECUNIT_SKIP_WHETSTONE=1.
# Without it the launcher exits 6 ("not installed") and agents fall through to the next route.
# The kernel egress jail (dedicated uid + nftables) is a separate, manual root step; see below.
WHETSTONE_DIR="${CLAUDE_DIR}/PAI/TOOLS/whetstone"
if [ -f "${WHETSTONE_DIR}/src/cli.ts" ]; then
  echo ""
  echo "── Whetstone (headless page reader) ──"
  INSTALL_WHETSTONE=1
  if [ -n "${SECUNIT_SKIP_WHETSTONE:-}" ]; then
    INSTALL_WHETSTONE=0
    echo "SECUNIT_SKIP_WHETSTONE set — skipping."
  elif [ "$(uname -s)" != "Linux" ] || [ "$(uname -m)" != "x86_64" ]; then
    INSTALL_WHETSTONE=0
    echo "Skipped: Whetstone's pinned curl-impersonate build is Linux x86_64 only ($(uname -s) $(uname -m) here)."
  elif [ -t 0 ]; then
    echo "Whetstone reads public pages as sanitized Markdown when WebFetch fails. It downloads"
    echo "curl-impersonate (sha256-pinned) and installs a \`whetstone\` command in ~/.local/bin."
    read -r -p "Install Whetstone? [Y/n] " REPLY
    case "$REPLY" in
      [nN]*) INSTALL_WHETSTONE=0 ;;
    esac
  fi
  if [ "$INSTALL_WHETSTONE" -eq 1 ]; then
    if (cd "${WHETSTONE_DIR}" && bun scripts/install-curl-impersonate.ts); then
      if [ "${CLAUDE_DIR}" = "${HOME}/.claude" ]; then
        bash "${WHETSTONE_DIR}/scripts/install-shim.sh" \
          || echo "⚠ whetstone shim installed but not first on PATH; add ~/.local/bin to PATH"
      else
        echo "⚠ PAI_INSTALL_ROOT is set; skipping the whetstone shim (it targets ~/.claude). Run the launcher directly:"
        echo "    cd / && bun --no-env-file --config=/dev/null ${CLAUDE_DIR}/PAI/TOOLS/Whetstone.ts fetch <url>"
      fi
      echo "✓ Whetstone installed (unjailed). Optional kernel egress jail, run once as root:"
      echo "    sudo bash ${WHETSTONE_DIR}/scripts/install-jail.sh"
    else
      echo "⚠ Whetstone: curl-impersonate download or checksum failed. PAI works without it."
    fi
  fi
fi

# 5. USER/ scaffold
USER_DEST="${CLAUDE_DIR}/PAI/USER"
if [ ! -d "$USER_DEST" ]; then
  cp -r "${CLAUDE_DIR}/PAI/TEMPLATES/User" "$USER_DEST"
  echo "✓ USER/ scaffold created"
fi

# 6. Post-install verification.
#
# Copying a file is not the same as the config being in effect. This asserts the outcome
# and exits non-zero when the install is broken, so a silent "Done" can never again cover
# a harness that isn't actually wired up.
echo ""
echo "── Verifying install ──"

VERIFY_FAILED=0

# settings.json exists and actually registers hooks.
if [ -f "$SETTINGS_DEST" ]; then
  HOOK_SUMMARY=$(bun -e '
    try {
      const hooks = JSON.parse(require("fs").readFileSync(process.argv[1], "utf-8")).hooks ?? {}
      const count = Object.values(hooks).flat().reduce((n, g) => n + (g.hooks?.length ?? 0), 0)
      console.log(Object.keys(hooks).length + " " + count)
    } catch (e) { console.log("INVALID " + e.message) }
  ' "$SETTINGS_DEST")
  case "$HOOK_SUMMARY" in
    INVALID*)
      echo "✗ settings.json is not valid JSON — ${HOOK_SUMMARY#INVALID }"
      VERIFY_FAILED=1
      ;;
    *)
      # Parse both numbers and require each to be non-zero. Glob-matching the string
      # (e.g. "0"*) is not sufficient: "1 0" — one event registering zero hooks, which a
      # hand-edit or a partial copy can produce — would slip through as a success.
      HOOK_EVENTS="${HOOK_SUMMARY%% *}"
      HOOK_COUNT="${HOOK_SUMMARY##* }"
      if ! [ "$HOOK_EVENTS" -gt 0 ] 2>/dev/null || ! [ "$HOOK_COUNT" -gt 0 ] 2>/dev/null; then
        echo "✗ settings.json has no hook registrations — the harness will not run."
        echo "  (events=${HOOK_EVENTS:-?}, registrations=${HOOK_COUNT:-?})"
        echo "  To go back: bash ${REPO_ROOT}/install.sh --rollback"
        VERIFY_FAILED=1
      else
        echo "✓ settings.json — ${HOOK_EVENTS} hook events, ${HOOK_COUNT} registrations"
      fi
      ;;
  esac
else
  echo "✗ settings.json missing at ${SETTINGS_DEST}"
  VERIFY_FAILED=1
fi

# CLAUDE.md — the operational doctrine the DA reads every session.
if [ -f "${CLAUDE_DIR}/CLAUDE.md" ]; then
  echo "✓ CLAUDE.md present"
else
  echo "✗ CLAUDE.md missing — the DA will start with no operational doctrine."
  VERIFY_FAILED=1
fi

# Core trees.
for d in skills hooks PAI; do
  if [ -d "${CLAUDE_DIR}/${d}" ]; then
    echo "✓ ${d}/ present"
  else
    echo "✗ ${d}/ missing at ${CLAUDE_DIR}/${d}"
    VERIFY_FAILED=1
  fi
done

echo ""
if [ "$VERIFY_FAILED" -ne 0 ]; then
  echo "═══ Install INCOMPLETE ══════════════════════════"
  echo ""
  echo "One or more checks failed above. secunit is not ready to use."
  echo "Re-run this installer, or open an issue with the failed check names."
  echo ""
  exit 1
fi

echo "═══ Done ════════════════════════════════════════"
echo ""
echo "Next steps:"
echo "  1. Open Claude Code:  cd ~/.claude && claude"
echo "  2. Confirm it loaded: ask your DA \"what mode are you in?\" — it should"
echo "     answer with a PAI mode banner, not a plain chat reply."
echo "  3. Try the three prompts under \"Your first ten minutes\" in the README —"
echo "     each one shows a different part of the harness working."
echo "  4. Optional, when you want it to know you: /interview (goals, projects, style)."
echo ""
