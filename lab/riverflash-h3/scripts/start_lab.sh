#!/usr/bin/env bash
# Start the isolated ComfyUI base on :8195. Refuses to run while the stable
# Riverfield ComfyUI (:8189) has a running or queued job.
set -euo pipefail
LAB="/home/zardoz/riverflash-h3-lab"
COMFY="/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI"
VENV="/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101"
busy() {
  curl -s http://127.0.0.1:8189/queue | python3 -c 'import json,sys; d=json.load(sys.stdin); raise SystemExit(0 if (d.get("queue_running") or d.get("queue_pending")) else 1)'
}
if busy; then echo "stable :8189 is busy; refusing to compete" >&2; exit 1; fi
if curl -sf -o /dev/null http://127.0.0.1:8195/system_stats; then echo "lab :8195 already running" >&2; exit 0; fi
cd "$COMFY"
export HSA_USE_SVM=0 HSA_ENABLE_SDMA=0
export PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
export PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
nohup "$VENV/bin/python" -B main.py --base-directory "$LAB/comfy-base" \
  --listen 127.0.0.1 --port 8195 --disable-auto-launch --dont-upcast-attention \
  --cache-none --disable-dynamic-vram --disable-pinned-memory \
  > "$LAB/logs/comfy-8195.log" 2>&1 &
echo $! > "$LAB/comfy.pid"
for _ in $(seq 1 90); do
  if curl -sf -o /dev/null http://127.0.0.1:8195/system_stats; then echo "lab ready pid $(cat "$LAB/comfy.pid")"; exit 0; fi
  sleep 2
done
echo "lab failed to start; see $LAB/logs/comfy-8195.log" >&2
exit 1
