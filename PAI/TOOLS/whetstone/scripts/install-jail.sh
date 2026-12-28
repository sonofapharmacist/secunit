#!/usr/bin/env bash
# install-jail.sh: one-time root setup that runs every Whetstone fetch as system user `whetstone`,
# whose packets the kernel refuses to route anywhere but the public internet on ports 80 and 443.
# Modeled on PAI/TOOLS/agy-egress-lockdown.sh. Linux + nftables + sudo + systemd.
#
# Run:   sudo bash scripts/install-jail.sh            (install or update; idempotent, safe to re-run)
#        sudo bash scripts/install-jail.sh --remove   (undo everything, user `whetstone` included)
#
# What it does:
#   1. System user `whetstone` (no login, no home, own group).
#   2. Copies the app (src/, package.json, vendor/curl-impersonate) and bun to /opt/whetstone,
#      owned by root, so uid whetstone can run it but not change it. Re-run after updating the repo.
#   3. /run/whetstone-rt/whetstone (tmpfiles.d, mode 2750, group = your group): where `--out` writes,
#      readable by you, swept by Whetstone after 24 h, gone at reboot.
#   4. nftables table `inet whetstone_egress` (own table; never `flush ruleset`): from uid whetstone,
#      only DNS to this host's resolvers and TCP 80/443 to public addresses leave. Loopback, RFC1918,
#      CGNAT/Tailscale, link-local, multicast, documentation and reserved ranges are rejected, and so is
#      every IPv6 destination outside 2000::/3 (which excludes NAT64 64:ff9b::/96), this host's own
#      addresses, and the global IPv6 prefixes on its own links (as of install: re-run if your provider
#      changes them). Loaded at boot, and again whenever nftables.service flushes the ruleset, by
#      whetstone-egress.service and verified loaded before the wrapper/sudoers are installed.
#   5. /usr/local/lib/whetstone/run: clears the environment and runs `bun /opt/whetstone/src/cli.ts`
#      inside /usr/local/lib/whetstone/sandbox (bubblewrap: no /run, /home or /var, so no socket files;
#      its own PID namespace; read-only system). It is the ONLY thing the invoking user may run as
#      whetstone. nftables governs IP; the sandbox closes what nftables can't see (SDR F1, 2026-12-04).
#      /opt/whetstone/VERSION records the commit and a hash of src/ (SDR F4).
#   6. /etc/sudoers.d/whetstone: you may run that wrapper as whetstone without a password (visudo-checked).
#   7. Runs scripts/jail-probe.sh to prove it.
set -euo pipefail

[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
APP=/opt/whetstone
NFT_FILE=/etc/nftables.d/whetstone-egress.nft
UNIT=/etc/systemd/system/whetstone-egress.service
WRAPPER=/usr/local/lib/whetstone/run
SANDBOX=/usr/local/lib/whetstone/sandbox
SUDOERS=/etc/sudoers.d/whetstone
TMPFILES=/etc/tmpfiles.d/whetstone.conf
OUT_DIR=/run/whetstone-rt/whetstone

# Before the prerequisite checks: removing must work when bwrap, bun or vendor/ is gone.
if [[ ${1:-} == --remove ]]; then
  systemctl disable --now whetstone-egress.service 2>/dev/null || true
  nft delete table inet whetstone_egress 2>/dev/null || true
  rm -rf "$UNIT" "$NFT_FILE" "$SUDOERS" /usr/local/lib/whetstone "$TMPFILES" "$APP" /run/whetstone-rt
  systemctl daemon-reload
  # The launcher reads "user whetstone without a wrapper" as a broken jail and refuses every fetch, so the
  # user goes too. Only a no-login system account, which is what this script creates.
  if entry=$(getent passwd whetstone); then
    if (( $(cut -d: -f3 <<<"$entry") < 1000 )) && [[ $entry == */nologin ]]; then userdel whetstone
    else echo "user whetstone is not the account this script creates; left in place" >&2; exit 1; fi
  fi
  echo "Removed rules, unit, sudoers, wrapper, app copy, output dir and user whetstone."
  exit 0
fi

OWNER=${SUDO_USER:?"run via sudo from your own account"}
OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
OWNER_GROUP=$(id -gn "$OWNER")
REPO=$(cd "$(dirname "$0")/.." && pwd)
for bin in /usr/sbin/nft /usr/sbin/visudo /usr/bin/bwrap; do
  [[ -x $bin ]] || { echo "missing $bin (install nftables / sudo / bubblewrap)" >&2; exit 1; }
done
BUN=$(sudo -u "$OWNER" bash -lc 'command -v bun' 2>/dev/null || true)
[[ -x ${BUN:-} ]] || BUN="$OWNER_HOME/.bun/bin/bun"
[[ -x $BUN ]] || { echo "can't find bun for $OWNER" >&2; exit 1; }
[[ -x $REPO/vendor/curl-impersonate/curl-impersonate ]] || { echo "run 'bun scripts/install-curl-impersonate.ts' in $REPO first" >&2; exit 1; }

# 1. user
id whetstone &>/dev/null || useradd --system --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin --user-group whetstone

# 2. app copy, root-owned
rm -rf "$APP.new"
install -d -o root -g root -m 0755 "$APP.new" "$APP.new/bin" "$APP.new/vendor"
cp -r "$REPO/src" "$REPO/package.json" "$APP.new/"
cp -r "$REPO/vendor/curl-impersonate" "$APP.new/vendor/"
install -o root -g root -m 0755 "$BUN" "$APP.new/bin/bun"
# Version stamp: the launcher hashes the repo's src/ the same way and warns when the jail is stale.
SRC_HASH=$(cd "$REPO/src" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
# An installed copy (PAI/TOOLS/whetstone/) is not a whetstone checkout: git -C there would report the
# enclosing repo's commit. Installed copies carry RELEASE_COMMIT instead, so prefer it.
if [[ -f $REPO/RELEASE_COMMIT ]]; then
  COMMIT=$(head -n1 "$REPO/RELEASE_COMMIT" | tr -cd '0-9a-f' | cut -c1-7)
else
  COMMIT=$(sudo -u "$OWNER" git -C "$REPO" rev-parse --short HEAD 2>/dev/null || true)
fi
COMMIT=${COMMIT:-unknown}
printf 'commit=%s\nsrc_sha256=%s\ninstalled=%s\n' "$COMMIT" "$SRC_HASH" "$(date -u +%FT%TZ)" > "$APP.new/VERSION"
chown -R root:root "$APP.new"; chmod -R u=rwX,go=rX "$APP.new"
rm -rf "$APP"; mv "$APP.new" "$APP"

# Clean up staging files on exit so failed runs leave no half-installed artifacts.
trap 'rm -f "$NFT_FILE.new" "$WRAPPER.new" "${TMP_SUDO:-}"' EXIT

# 3. --out directory on tmpfs, setgid so files land in your group
cat > "$TMPFILES" <<EOF
d /run/whetstone-rt 0755 root root -
d $OUT_DIR 2750 whetstone $OWNER_GROUP -
EOF
systemd-tmpfiles --create "$TMPFILES"

# 4. nftables egress table + boot unit (must be verified loaded before wrapper/sudoers exist)
install -d -m 0755 /etc/nftables.d
DNS4=$(awk '$1 == "nameserver" && $2 ~ /^[0-9.]+$/ { print $2 }' /etc/resolv.conf | sort -u | paste -sd, -)
[[ -n $DNS4 ]] || echo "warning: no IPv4 nameserver in /etc/resolv.conf; whetstone will have no DNS" >&2
# LAN neighbours can have global IPv6 addresses, which the ranges below don't cover.
ONLINK6=$({ ip -6 route show 2>/dev/null || true; } | awk '$1 ~ /^[23][0-9a-f]*:.*\// && !/ via / { print $1 }' | sort -u | paste -sd, -)
PRIVATE4="0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4"
{
  echo "# Egress lockdown for uid whetstone. Own table only; never flush ruleset."
  echo "# Generated by whetstone/scripts/install-jail.sh; DNS allow-list from /etc/resolv.conf: ${DNS4:-none}"
  echo "table inet whetstone_egress"
  echo "delete table inet whetstone_egress"
  echo "table inet whetstone_egress {"
  echo "  chain output {"
  echo "    type filter hook output priority 0; policy accept;"
  if [[ -n $DNS4 ]]; then
    echo "    meta skuid \"whetstone\" ip daddr { $DNS4 } udp dport 53 accept"
    echo "    meta skuid \"whetstone\" ip daddr { $DNS4 } tcp dport 53 accept"
  fi
  echo "    meta skuid \"whetstone\" fib daddr type local counter reject"
  [[ -z $ONLINK6 ]] || echo "    meta skuid \"whetstone\" ip6 daddr { $ONLINK6 } counter reject"
  echo "    meta skuid \"whetstone\" ip daddr { $PRIVATE4 } counter reject"
  echo "    meta skuid \"whetstone\" meta nfproto ipv6 ip6 daddr != 2000::/3 counter reject"
  echo "    meta skuid \"whetstone\" meta nfproto ipv6 ip6 daddr { 2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20 } counter reject"
  echo "    meta skuid \"whetstone\" meta l4proto tcp tcp dport != { 80, 443 } counter reject"
  echo "    meta skuid \"whetstone\" meta l4proto != tcp counter reject"
  echo "  }"
  echo "}"
} > "$NFT_FILE.new"
chmod 0644 "$NFT_FILE.new"
nft -c -f "$NFT_FILE.new"
mv "$NFT_FILE.new" "$NFT_FILE"
cat > "$UNIT" <<EOF
[Unit]
Description=Egress lockdown for Whetstone (uid whetstone)
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
# The stock /etc/nftables.conf starts with "flush ruleset", which drops this table too: load after it,
# and load again whenever it is restarted or reloaded.
After=nftables.service
PartOf=nftables.service
ReloadPropagatedFrom=nftables.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f $NFT_FILE
ExecReload=/usr/sbin/nft -f $NFT_FILE
ExecStop=/usr/sbin/nft delete table inet whetstone_egress

[Install]
WantedBy=multi-user.target nftables.service
EOF
systemctl daemon-reload
systemctl enable --now whetstone-egress.service
systemctl restart whetstone-egress.service

systemctl is-active --quiet whetstone-egress.service || { echo "FAILED: whetstone-egress.service is not active" >&2; exit 1; }
nft list table inet whetstone_egress >/dev/null || { echo "FAILED: nftables table inet whetstone_egress is not loaded" >&2; exit 1; }

# 5. wrapper + 6. sudoers (only installed after egress filter is verified active and loaded)
TMP_SUDO=$(mktemp)
echo "$OWNER ALL=(whetstone) NOPASSWD: $WRAPPER" > "$TMP_SUDO"
visudo -cf "$TMP_SUDO" >/dev/null
install -d -o root -g root -m 0755 /usr/local/lib/whetstone
install -o root -g root -m 0755 "$REPO/scripts/sandbox.sh" "$SANDBOX"
cat > "$WRAPPER.new" <<EOF
#!/bin/sh
# Runs Whetstone as uid whetstone with a clean environment, inside the sandbox.
# Installed by whetstone/scripts/install-jail.sh.
cd /
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME=/nonexistent XDG_RUNTIME_DIR=/run/whetstone-rt \\
  BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 DO_NOT_TRACK=1 \\
  $SANDBOX $APP/bin/bun --no-install $APP/src/cli.ts "\$@"
EOF
chown root:root "$WRAPPER.new"; chmod 0755 "$WRAPPER.new"
mv "$WRAPPER.new" "$WRAPPER"
install -o root -g root -m 0440 "$TMP_SUDO" "$SUDOERS"; rm -f "$TMP_SUDO"

echo
echo "Installed. Checks:"
id whetstone
if sudo -l -U "$OWNER" 2>/dev/null | grep -qF "(whetstone) NOPASSWD: $WRAPPER"; then
  echo "sudoers: $OWNER may run $WRAPPER as whetstone"
else
  echo "FAILED: sudoers does not let $OWNER run $WRAPPER as whetstone; check $SUDOERS" >&2
  exit 1
fi
systemctl is-active --quiet whetstone-egress.service || { echo "FAILED: whetstone-egress.service is not active" >&2; exit 1; }
echo
bash "$REPO/scripts/jail-probe.sh"
