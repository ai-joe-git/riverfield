#!/usr/bin/env bash
# Profile one isolated ComfyUI prompt with rocprofv3.
# Usage: scripts/profile_comfy.sh GRAPH.json LABEL
# Requires the stable 8189 queue to be empty. Never touches the stable install.
set -euo pipefail
LAB="/home/zardoz/riverflash-h3-lab"
GRAPH="${1:?graph json required}"
LABEL="${2:?label required}"
OUT="$LAB/results/profile-$LABEL"
LOG="$LAB/logs/profile-$LABEL.log"
PIDFILE="$LAB/comfy.pid"
VENV="/home/zardoz/comfyui-vanilla-gfx1151/.venv-r101"
COMFY="/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI"

busy() {
  curl -s http://127.0.0.1:8189/queue | python3 -c 'import json,sys; d=json.load(sys.stdin); raise SystemExit(0 if (d.get("queue_running") or d.get("queue_pending")) else 1)'
}
if busy; then echo "stable ComfyUI is busy; refusing to compete" >&2; exit 1; fi
if curl -sf -o /dev/null http://127.0.0.1:8195/system_stats; then
  echo "lab ComfyUI already running on 8195; stop it first" >&2; exit 1
fi

mkdir -p "$OUT"
cd "$COMFY"
export HSA_USE_SVM=0 HSA_ENABLE_SDMA=0
export PYTORCH_HIP_ALLOC_CONF=expandable_segments:True
export PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
unset RIVERFLASH_TAEH3
# Kernel trace only: the HIP runtime trace is much larger and not needed for op-class splits.
nohup rocprofv3 --kernel-trace --stats -f json -o "$OUT/trace" -- \
  "$VENV/bin/python" -B main.py --base-directory "$LAB/comfy-base" \
  --listen 127.0.0.1 --port 8195 --disable-auto-launch --dont-upcast-attention \
  --cache-none --disable-dynamic-vram --disable-pinned-memory > "$LOG" 2>&1 &
PROF_PID=$!
echo "$PROF_PID" > "$PIDFILE"
for _ in $(seq 1 90); do
  if curl -sf -o /dev/null http://127.0.0.1:8195/system_stats; then break; fi
  sleep 2
done
if ! curl -sf -o /dev/null http://127.0.0.1:8195/system_stats; then
  echo "lab ComfyUI did not start; see $LOG" >&2; kill -TERM "$PROF_PID" 2>/dev/null || true; exit 1
fi
if busy; then echo "stable ComfyUI became busy; stopping lab" >&2; kill -TERM "$PROF_PID" 2>/dev/null || true; exit 1; fi
python3 "$LAB/scripts/run_workflow.py" --graph "$GRAPH" --label "profile-$LABEL" --timeout 1200 || true
kill -TERM "$PROF_PID" 2>/dev/null || true
sleep 8
echo "trace: $OUT/trace.*"
