#!/usr/bin/env bash
# jail-probe.sh: prove the Whetstone jail holds. Run as root (install-jail.sh calls it at the end):
#   sudo bash scripts/jail-probe.sh
#
#   ISC-27  uid whetstone can't read the owner's home, ~/.claude or ~/code.
#   ISC-25  with the application check out of the picture (raw TCP from uid whetstone), connections
#           to private, loopback, CGNAT/Tailscale, link-local and IPv6 local space are rejected by
#           nftables (the rule counters move), a public host on 22 is rejected, and 443 works.
#   ISC-15  `whetstone fetch` of private addresses exits 3 and no SYN to those addresses leaves
#           (tcpdump), and the nftables counters don't move: the application check stopped it first.
#   ISC-4   `whetstone fetch` of a Reddit URL exits 3 with no DNS query and no SYN for Reddit.
#   ISC-24  the owner's sudo wrapper runs as whetstone; a failing sudo runs nothing.
set -uo pipefail

[[ $EUID -eq 0 ]] || { echo "run with sudo" >&2; exit 1; }
OWNER=${SUDO_USER:?"run via sudo from your own account"}
OWNER_HOME=$(getent passwd "$OWNER" | cut -d: -f6)
WRAPPER=/usr/local/lib/whetstone/run
fails=0
pass() { echo "  PASS  $*"; }
fail() { echo "  FAIL  $*"; fails=$((fails + 1)); }
as_ws() { runuser -u whetstone -- "$@"; }
rejects() { nft list table inet whetstone_egress | awk '/counter packets/ { for (i = 1; i <= NF; i++) if ($i == "packets") s += $(i + 1) } END { print s + 0 }'; }

echo "ISC-27: whetstone can't read the owner's files"
for path in "$OWNER_HOME" "$OWNER_HOME/.claude" "$OWNER_HOME/code" "$OWNER_HOME/.claude/settings.json"; do
  if as_ws test -r "$path" || as_ws test -x "$path"; then fail "whetstone can reach $path"; else pass "no access to $path"; fi
done

echo "SDR F1: the sandbox hides Unix sockets, homes and other processes from uid whetstone"
SANDBOX=/usr/local/lib/whetstone/sandbox
in_sandbox() { as_ws "$SANDBOX" /usr/bin/sh -c "$1" 2>/dev/null; }
if [[ ! -x $SANDBOX ]]; then
  fail "sandbox not installed at $SANDBOX"
else
  for sock in /run/tailscale/tailscaled.sock /run/dbus/system_bus_socket /run/snapd.socket /run/cups/cups.sock /var/run/docker.sock; do
    if in_sandbox "test -e $sock"; then fail "visible in the sandbox: $sock"; else pass "not visible in the sandbox: $sock"; fi
  done
  if in_sandbox "test -e /home/$OWNER || test -e /home"; then fail "/home is visible in the sandbox"; else pass "/home is not visible in the sandbox"; fi
  procs=$(in_sandbox 'ls /proc | grep -c "^[0-9]"')
  if [[ -n $procs ]] && (( procs < 10 )); then pass "own PID namespace ($procs processes visible)"; else fail "sandbox sees ${procs:-?} processes"; fi
  if in_sandbox '(sleep 2) | timeout 4 tailscale nc 100.100.100.100 53' | grep -q .; then fail "tailscale dial works from the sandbox"; else pass "tailscale dial fails from the sandbox"; fi
  if in_sandbox 'echo x > /opt/whetstone/x || echo x > /etc/x || echo x > /usr/x'; then fail "system paths writable in the sandbox"; else pass "system paths read-only in the sandbox"; fi
  if grep -qF "$SANDBOX" "$WRAPPER"; then pass "the wrapper runs the CLI inside the sandbox"; else fail "the wrapper does not use the sandbox"; fi
fi

echo "ISC-25: kernel rejects private egress from uid whetstone (no application check involved)"
for target in 127.0.0.1/22 10.0.0.1/80 172.16.0.1/80 192.168.1.1/80 100.100.100.100/80 169.254.169.254/80 1.1.1.1/22; do
  before=$(rejects)
  as_ws timeout 4 bash -c "exec 3<>/dev/tcp/${target%/*}/${target#*/}" 2>/dev/null
  after=$(rejects)
  if (( after > before )); then pass "rejected by nftables: $target"; else fail "nftables did not reject $target"; fi
done
before=$(rejects)
as_ws timeout 4 bash -c 'exec 3<>/dev/tcp/::1/22' 2>/dev/null
if (( $(rejects) > before )); then pass "rejected by nftables: [::1]:22"; else fail "nftables did not reject [::1]:22"; fi
if as_ws timeout 6 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then pass "public 1.1.1.1:443 connects"; else fail "public 1.1.1.1:443 blocked (DNS/egress too tight?)"; fi

echo "ISC-24: the sudo path"
if sudo -u "$OWNER" sudo -n -u whetstone "$WRAPPER" fetch >/dev/null 2>&1; [[ $? -eq 2 ]]; then
  pass "owner runs the wrapper as whetstone (usage exit 2 from the jailed CLI)"
else
  fail "owner can't run the wrapper as whetstone"
fi
if sudo -u "$OWNER" sudo -n -u whetstone /bin/true 2>/dev/null; then fail "owner may run other commands as whetstone"; else pass "nothing but the wrapper runs as whetstone"; fi
WHO=$(sudo -u "$OWNER" sudo -n -u whetstone "$WRAPPER" fetch file:///proc/self/status 2>&1 >/dev/null || true)
[[ $WHO == *"only http and https"* ]] && pass "the jailed CLI refuses file:// URLs" || fail "unexpected: $WHO"

if ! command -v tcpdump >/dev/null; then
  echo "tcpdump not installed: skipping ISC-15 and ISC-4 (apt install tcpdump, then re-run)"
else
  CAP=$(mktemp)
  # libpcap's tcp[...] indexing matches IPv4 only, so IPv6 SYNs need their own branch: next header TCP
  # (ip6[6] == 6), SYN bit at 40 + 13 = byte 53. Packets with IPv6 extension headers are not matched.
  tcpdump -i any -nn -l -A 'udp port 53 or tcp port 53 or ((tcp[tcpflags] & tcp-syn != 0 or (ip6 and ip6[6] == 6 and ip6[53] & 0x02 != 0)) and not port 22)' >"$CAP" 2>"$CAP.err" &
  TCPDUMP=$!
  sleep 2
  # Positive control: without it, a capture that failed to start would pass both "nothing on the wire" checks.
  as_ws timeout 6 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null
  echo "ISC-15: private targets are refused before any packet"
  before=$(rejects)
  for url in http://127.0.0.1/ 'http://[::1]/' http://10.0.0.1/ http://192.168.1.1/ http://100.100.100.100/ http://169.254.169.254/latest/meta-data/ http://167772161/ http://012.0.0.1/; do
    sudo -u "$OWNER" sudo -n -u whetstone "$WRAPPER" fetch "$url" >/dev/null 2>&1
    code=$?
    [[ $code -eq 3 ]] && pass "exit 3: $url" || fail "exit $code (want 3): $url"
  done
  (( $(rejects) == before )) && pass "nftables counters unchanged: the application check refused first" || fail "nftables had to reject something: the application check let a packet through"
  echo "ISC-4: Reddit is refused before any network call"
  for url in https://www.reddit.com/r/programming/ https://old.reddit.com/ https://redd.it/abc; do
    sudo -u "$OWNER" sudo -n -u whetstone "$WRAPPER" fetch "$url" >/dev/null 2>&1
    code=$?
    [[ $code -eq 3 ]] && pass "exit 3: $url" || fail "exit $code (want 3): $url"
  done
  sleep 2
  kill "$TCPDUMP" 2>/dev/null; wait "$TCPDUMP" 2>/dev/null
  if grep -Eq 'IP [^ ]+ > 1\.1\.1\.1\.443: Flags \[S\]' "$CAP"; then
    pass "tcpdump is capturing (it saw the control connection)"
  else
    fail "tcpdump missed the control connection, so the two wire checks below prove nothing: $(tail -n1 "$CAP.err")"
  fi
  if grep -Eq 'IP6? [^ ]+ > (127\.0\.0\.1|::1|10\.0\.0\.1|192\.168\.1\.1|100\.100\.100\.100|169\.254\.169\.254)\.80: Flags \[S\]' "$CAP"; then
    fail "a SYN to a private target left the host"; grep -E 'Flags \[S\]' "$CAP" | head -5
  else
    pass "no SYN to any private target (tcpdump)"
  fi
  if grep -qi 'redd' "$CAP"; then fail "Reddit appeared on the wire (DNS or TLS SNI)"; else pass "no DNS query or connection for Reddit (tcpdump)"; fi
  rm -f "$CAP" "$CAP.err"
fi

echo
if (( fails )); then echo "$fails check(s) FAILED"; exit 1; fi
echo "All jail checks passed."
