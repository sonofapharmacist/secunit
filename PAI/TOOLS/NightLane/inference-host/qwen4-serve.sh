#!/bin/bash
# Night lane: one Qwen4-35B-A3B dondon Q5_K_S server pinned to one V100.  usage: qwen4-serve.sh GPU PORT
# Settings from the 2026-12-22 bench (bench_lane preset qwen4_dondon_q5ks_agent_b4096): 6/6 on the
# agent loop at 128K, median 453 s. ~28 GB of 32.7 per card. Reasoning budget 4096, xhigh effort,
# MTP draft depth 2, preserved reasoning, engram table on CPU (mmap, shared by both copies).
# 128K ctx: Qwen Code reserves ~30K for its own prompt + tools; 64K left too little reply room (12-19).
# Selected by serve_script in night-lane.yaml; q38-serve.sh is the rollback.
set -euo pipefail
GPU=${1:?gpu}; PORT=${2:?port}
MODEL=${NIGHTLANE_MODEL:-$HOME/models/qwen4-35b-a3b-dondon/Q5_K_S-patched/Qwen4-35B-A3B-dondon-Q5_K_S-00001-of-00002.gguf}
# Same symlink prod uses, so the lane follows prod's build (v1.2.0 since 2026-12-19) and its rollback.
BIN=$HOME/llama-units/llama-server
[ -x "$BIN" ] || { echo "qwen4-serve.sh: $BIN missing or not executable" >&2; exit 1; }
CUDA_VISIBLE_DEVICES=$GPU setsid nohup "$BIN" -m "$MODEL" -ngl 99 --host 0.0.0.0 --port "$PORT" \
  -c 131072 -np 1 --cache-ram 0 --alias qwen4_dondon_b4096 --jinja -fa on \
  -ot per_layer_token_embd=CPU \
  --reasoning-effort xhigh --reasoning-budget 4096 --reasoning-preserve \
  --spec-type draft-mtp --spec-draft-n-max 2 \
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 \
  > "/tmp/nightlane-$PORT.log" 2>&1 < /dev/null &
echo "started gpu $GPU port $PORT pid $!"
