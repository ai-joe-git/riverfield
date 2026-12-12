#!/usr/bin/env bash
# Stop only the isolated lab ComfyUI on :8195. Never touches :8189.
set -euo pipefail
LAB="/home/zardoz/riverflash-h3-lab"
if [[ -f "$LAB/comfy.pid" ]]; then
  pid=$(cat "$LAB/comfy.pid")
  kill -TERM "$pid" 2>/dev/null || true
  for _ in $(seq 1 30); do
    if ! kill -0 "$pid" 2>/dev/null; then rm -f "$LAB/comfy.pid"; echo "lab stopped"; exit 0; fi
    sleep 1
  done
  echo "lab pid $pid did not stop; investigate manually" >&2
  exit 1
fi
echo "no lab pid file"
