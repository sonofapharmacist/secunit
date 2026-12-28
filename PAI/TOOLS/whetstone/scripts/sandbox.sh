#!/bin/sh
# Runs one command in Whetstone's sandbox. Installed by whetstone/scripts/install-jail.sh.
# Network: the host's, so nftables governs IP egress for uid whetstone.
# File system: /usr, a few /etc files and /opt/whetstone read-only. No /run, /home or /var, so no
# socket files (tailscaled, D-Bus, snapd, cups) and nothing of anyone's home. Not covered: abstract Unix
# sockets, which belong to the shared network namespace and which nftables doesn't filter; whatever
# listens on one must check its peer. New PID, IPC, UTS and
# user namespaces, so no view of other processes. Only /tmp (tmpfs) and the --out directory are writable:
# --remount-ro / freezes bwrap's root tmpfs, which otherwise lets /etc/x or /x be created (jail probe
# 2026-12-08: "system paths writable"). It must come after every mount that creates a path on root.
OUT=/run/whetstone-rt/whetstone
exec /usr/bin/bwrap \
  --ro-bind /usr /usr \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin --symlink usr/sbin /sbin \
  --ro-bind-try /etc/resolv.conf /etc/resolv.conf \
  --ro-bind-try /etc/ssl /etc/ssl \
  --ro-bind-try /etc/ca-certificates /etc/ca-certificates \
  --ro-bind-try /etc/hosts /etc/hosts \
  --ro-bind-try /etc/nsswitch.conf /etc/nsswitch.conf \
  --ro-bind-try /etc/gai.conf /etc/gai.conf \
  --ro-bind-try /etc/localtime /etc/localtime \
  --ro-bind /opt/whetstone /opt/whetstone \
  --proc /proc --dev /dev --tmpfs /tmp \
  --dir /run/whetstone-rt --bind-try "$OUT" "$OUT" \
  --unshare-all --share-net --die-with-parent --new-session \
  --cap-drop ALL \
  --remount-ro / \
  --chdir / \
  -- "$@"
