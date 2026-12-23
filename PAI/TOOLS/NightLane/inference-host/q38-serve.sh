#!/bin/bash
# Night lane: one Qwen3.8-27B server pinned to one V100.  usage: q38-serve.sh GPU PORT
# Settings from the 2026-10-14 bench: reasoning budget 4096, MTP draft depth 2, preserved
# reasoning across turns, 65k ctx (~21.9 GB of 32.7), Qwen thinking-mode sampler pinned here
# because Qwen Code sends no sampling params of its own.
set -euo pipefail
GPU=${1:?gpu}; PORT=${2:?port}
MODEL=${NIGHTLANE_MODEL:-/data/models/qwen38-27b/Qwen3.8-27B-UD-Q4_K_XL.gguf}
# Same symlink prod uses, so the lane follows prod's build (v1.2.0 since 2026-12-19) and its rollback.
BIN=$HOME/llama-units/llama-server
[ -x "$BIN" ] || { echo "q38-serve.sh: $BIN missing or not executable" >&2; exit 1; }
CUDA_VISIBLE_DEVICES=$GPU setsid nohup "$BIN" -m "$MODEL" -ngl 99 --host 0.0.0.0 --port "$PORT" \
  -c 65536 -np 1 --cache-ram 0 --alias qwen38_27b_b4096 --jinja \
  --reasoning-budget 4096 --reasoning-budget-message "

Okay, I have thought about this enough. I will now stop deliberating and write the final answer.
" --reasoning-preserve --spec-type draft-mtp --spec-draft-n-max 2 \
  --temp 1.0 --top-p 0.95 --top-k 20 --min-p 0 \
  > "/tmp/nightlane-$PORT.log" 2>&1 < /dev/null &
echo "started gpu $GPU port $PORT pid $!"
