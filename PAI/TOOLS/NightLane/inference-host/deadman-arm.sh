#!/bin/bash
# Night lane dead-man: restore prod as root in SECS seconds. Installed root-owned as
# /usr/local/sbin/nightlane-deadman-arm. sudoers grants it with any args, so every arg is checked
# here before it reaches systemd-run; the unit name and the restore path are fixed.
# Usage: nightlane-deadman-arm SECS PORT...
SECS=$1; shift || true
[[ "$SECS" =~ ^[0-9]+$ ]] || { echo "nightlane-deadman-arm: bad seconds '$SECS'" >&2; exit 2; }
for p in "$@"; do [[ "$p" =~ ^[0-9]+$ ]] || { echo "nightlane-deadman-arm: bad port '$p'" >&2; exit 2; }; done
exec systemd-run --unit nightlane-deadman --on-active="${SECS}s" /usr/local/sbin/nightlane-restore "$@"
