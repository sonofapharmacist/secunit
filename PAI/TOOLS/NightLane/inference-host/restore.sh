#!/bin/bash
# Night lane restore: stop the lane's Qwen3.8 servers, bring prod back. Idempotent.
# Installed root-owned as /usr/local/sbin/nightlane-restore; called by the orchestrator (sudo -n)
# and by the dead-man timer (root, systemd-run). The lane does not deploy this file.
# Never edits unit files. llama-server-fast BindsTo llama-server, so start both, in order.
# Usage: restore.sh PORT... (the lane servers' ports from night-lane.yaml; default 11437 11438).
# Match the lane's servers by their ports, not the model file, so a NIGHTLANE_MODEL override still matches.
PORTS=("$@"); [ ${#PORTS[@]} -eq 0 ] && PORTS=(11437 11438)
for p in "${PORTS[@]}"; do [[ "$p" =~ ^[0-9]+$ ]] || { echo "restore.sh: bad port '$p'" >&2; exit 2; }; done
ALT=$(IFS='|'; echo "${PORTS[*]}")
LANE="[l]lama-server .*--port ($ALT)( |$)"
pkill -f "$LANE" || true
# Wait for the CUDA contexts (~22 GB each) to be released before prod allocates; escalate if stuck.
for _ in $(seq 1 20); do pgrep -f "$LANE" >/dev/null || break; sleep 1; done
pkill -9 -f "$LANE" 2>/dev/null && sleep 3
systemctl start llama-server
# --no-block: the fast unit's ExecStartPre waits for prod to serve (OOM fix 2026-10-14), which can
# outlast the orchestrator's ssh timeout. The orchestrator polls both prod ports afterwards anyway.
systemctl start --no-block llama-server-fast
echo "restore issued $(date -u +%FT%TZ)"
