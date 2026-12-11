#!/usr/bin/env bash
# install-shim.sh: put `whetstone` on PATH as a shim for the PAI launcher (PAI/TOOLS/Whetstone.ts).
#
# Run:   bash scripts/install-shim.sh            (as yourself, not sudo; idempotent)
#        bash scripts/install-shim.sh --remove
#
# Why a shim and not `bun link`: `bun link` exposes src/cli.ts directly, which runs as you, outside
# the jail, with no log line. The launcher is what switches the jail on (sudo -u whetstone ...), keeps
# the GitHub token off argv, and logs to MEMORY/OBSERVABILITY/whetstone.jsonl. It refuses to start
# unless bun runs with --no-env-file --config=/dev/null from `/`, so a .env or bunfig.toml in the
# caller's directory can't run code or redirect PATH before main(). This shim does exactly that.
set -euo pipefail

[[ $EUID -ne 0 ]] || { echo "run as yourself, not root" >&2; exit 1; }
BIN_DIR="$HOME/.local/bin"
SHIM="$BIN_DIR/whetstone"
LAUNCHER="$HOME/.claude/PAI/TOOLS/Whetstone.ts"
BUN="$HOME/.bun/bin/bun"

if [[ ${1:-} == --remove ]]; then
  rm -f "$SHIM"
  echo "Removed $SHIM"
  exit 0
fi

[[ -f $LAUNCHER ]] || { echo "PAI launcher not found at $LAUNCHER (sync ~/.claude first)" >&2; exit 1; }
[[ -x $BUN ]] || { echo "bun not found at $BUN" >&2; exit 1; }

# A `bun link` from earlier would shadow or confuse this; remove it.
if [[ -L $HOME/.bun/bin/whetstone || -f $HOME/.bun/bin/whetstone ]]; then
  rm -f "$HOME/.bun/bin/whetstone"
  echo "Removed old bun link at ~/.bun/bin/whetstone"
fi

mkdir -p "$BIN_DIR"
cat > "$SHIM" <<'EOF'
#!/usr/bin/env bash
# Shim for ~/.claude/PAI/TOOLS/Whetstone.ts (installed by whetstone/scripts/install-shim.sh).
# cd / and disable .env + bunfig.toml loading; the launcher refuses to start otherwise.
cd / || exit 1
exec "$HOME/.bun/bin/bun" --no-env-file --config=/dev/null "$HOME/.claude/PAI/TOOLS/Whetstone.ts" "$@"
EOF
chmod 755 "$SHIM"
echo "Installed $SHIM"

hash -r
found=$(command -v whetstone || true)
if [[ $found != "$SHIM" ]]; then
  echo "warning: 'whetstone' resolves to '${found:-nothing}', not $SHIM; put $BIN_DIR first on PATH" >&2
  exit 1
fi
