#!/usr/bin/env bash
# RiverField backend on the local ROCm ComfyUI.
#
#   ComfyUI :8189  (port fixe ; 8181 reste à ton ComfyUI de 15_RUN_COMFYUI_ROCM101.sh,
#                   même venv et mêmes flags. Si un ComfyUI Riverfield écoute déjà sur
#                   :8189, on s'y ATTACHE : aucun second worker, la file GPU sérialise.)
#   comfy-api-proxy :8190   (Comfy API v2, no auth)
#   gateway :8000           (RIVERFIELD_TOKEN, unloads the GPU when the app changes)
#
# Ctrl+C stops the three processes. Then, in another terminal: ./run-web.sh
set -Eeuo pipefail

RIVERFIELD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMFY_ROOT="/home/zardoz/comfyui-vanilla-gfx1151"
COMFYUI="$COMFY_ROOT/ComfyUI"
VENV="$COMFY_ROOT/.venv-r101"
COMFY_PORT="${COMFY_PORT:-8189}"   # port fixe ; 8181 reste à ton ComfyUI de 15_RUN
PROXY_PORT="${PROXY_PORT:-$((COMFY_PORT + 1))}"
GATEWAY_PORT="${GATEWAY_PORT:-8000}"

port_busy() { (echo > "/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
comfy_bridge_ready() {  # the custom node every Riverfield ComfyUI exposes
  curl -fsS -m 3 "http://127.0.0.1:$1/riverfield-memory/status" >/dev/null 2>&1
}

# One fixed port, never a second worker. If a Riverfield-capable ComfyUI already listens,
# Riverfield attaches to it: the GPU queue serializes the work, nothing is respawned.
COMFY_EXTERNAL=0
if port_busy "$COMFY_PORT"; then
  if comfy_bridge_ready "$COMFY_PORT"; then
    COMFY_EXTERNAL=1
    echo "== ComfyUI déjà en écoute sur :$COMFY_PORT → Riverfield s'y attache (aucun second lancement)"
  else
    echo "ERROR: le port $COMFY_PORT est occupé par un service qui n'est pas un ComfyUI Riverfield." >&2
    ss -ltnp "sport = :$COMFY_PORT" >&2 2>/dev/null || true
    exit 1
  fi
fi
if port_busy "$PROXY_PORT"; then
  echo "ERROR: le port $PROXY_PORT du proxy ComfyUI est déjà occupé (instance Riverfield précédente ?)." >&2
  ss -ltnp "sport = :$PROXY_PORT" >&2 2>/dev/null || true
  exit 1
fi
if port_busy "$GATEWAY_PORT"; then
  echo "ERROR: le port $GATEWAY_PORT du gateway est occupé (COMFY_BASE_URL dans .env pointe dessus)"
  exit 1
fi
LOG_DIR="${RIVERFIELD_LOG:-/tmp/opencode/riverfield}"
PORT_FILE="$LOG_DIR/ports.env"
mkdir -p "$LOG_DIR"
printf 'COMFY_PORT=%s\nPROXY_PORT=%s\nGATEWAY_PORT=%s\nCOMFY_EXTERNAL=%s\nCOMFY_DIR=%s\n' \
  "$COMFY_PORT" "$PROXY_PORT" "$GATEWAY_PORT" "$COMFY_EXTERNAL" "$COMFYUI" > "$PORT_FILE"
export COMFY_PORT PROXY_PORT GATEWAY_PORT RIVERFIELD_COMFY_EXTERNAL="$COMFY_EXTERNAL"

set -a
# shellcheck disable=SC1091
source "$RIVERFIELD_DIR/.env"
set +a
: "${RIVERFIELD_TOKEN:?no RIVERFIELD_TOKEN in $RIVERFIELD_DIR/.env (python tools/setup_token.py --env-only)}"

[[ -x "$VENV/bin/python" ]] || { echo "ERROR: venv missing: $VENV"; exit 1; }
[[ -x "$VENV/bin/comfy-api-proxy" ]] || { echo "ERROR: comfy-api-proxy missing in $VENV (pip install comfy-api-proxy==0.1.6)"; exit 1; }
# le proxy ignore les sorties ComfyUI de type 3d : sans ce patch, les .glb n'arrivent jamais
"$VENV/bin/python" "$RIVERFIELD_DIR/local/patch-proxy.py" || true

source "$VENV/bin/activate"

# Same environment hygiene as 15_RUN_COMFYUI_ROCM101.sh.
unset PYTHONPATH 2>/dev/null || true
unset HSA_OVERRIDE_GFX_VERSION 2>/dev/null || true
unset PYTORCH_HIP_ALLOC_CONF 2>/dev/null || true
unset PYTORCH_CUDA_ALLOC_CONF 2>/dev/null || true
unset TORCH_ROCM_AOTRITON_ENABLE_EXPERIMENTAL 2>/dev/null || true
unset COMFY_KITCHEN_DISABLE_HIP 2>/dev/null || true
unset COMFY_KITCHEN_DISABLE_TRITON 2>/dev/null || true
unset PYTORCH_TUNABLEOP_ENABLED 2>/dev/null || true
# SVM : sur gfx1151 (Strix Halo, mémoire unifiée) le gestionnaire SVM du noyau part en
# livelock (kworker svm_range_restore_work à 100 %, visible dans journalctl) et le GPU finit
# en "ring gfx_0.0.0 timeout" + reset, ce qui tue la session graphique.
# Correctif documenté par ROCm : HSA_USE_SVM=0 (ROCm/TheRock#2684, "3x speedup on Hunyuan
# Video ... HSA_USE_SVM=0 fix" : même enchaînement svm_range_restore_work -> ring timeout ->
# reset). HSA_ENABLE_SDMA=0 évite les hang de copies SDMA.
export HSA_USE_SVM=0
export HSA_ENABLE_SDMA=0

# H3 optimized execution profile (baseline 9c2da46, production default). The TE flags are read by
# the installed ComfyUI patch at import/encode time; they are inert on an unpatched install. The
# web server verifies these exact values plus the barrier/VLM node classes before it queues a
# prompt. Set RIVERFIELD_H3_PROFILE=standard to render the standard DWD graph instead.
if [[ "${RIVERFIELD_H3_PROFILE:-optimized}" == "standard" ]]; then
  export RIVERFIELD_TE_QUANTIZED_MM="${RIVERFIELD_TE_QUANTIZED_MM:-0}"
  export RIVERFIELD_TE_W4A8_PREFILL="${RIVERFIELD_TE_W4A8_PREFILL:-0}"
  export RIVERFIELD_TE_SELECTIVE_DONOR="${RIVERFIELD_TE_SELECTIVE_DONOR:-0}"
else
  export RIVERFIELD_TE_QUANTIZED_MM="${RIVERFIELD_TE_QUANTIZED_MM:-1}"
  export RIVERFIELD_TE_W4A8_PREFILL="${RIVERFIELD_TE_W4A8_PREFILL:-1}"
  export RIVERFIELD_TE_SELECTIVE_DONOR="${RIVERFIELD_TE_SELECTIVE_DONOR:-1}"
fi
export RIVERFIELD_H3_COND_SYNC="${RIVERFIELD_H3_COND_SYNC:-0}"
export RIVERFIELD_TE_LORA_CACHE="${RIVERFIELD_TE_LORA_CACHE:-0}"
export RIVERFIELD_H3_CONDITION_DIAG="${RIVERFIELD_H3_CONDITION_DIAG:-1}"
export RIVERFIELD_SLA_DIAG="${RIVERFIELD_SLA_DIAG:-1}"

PIDS=()
cleanup() {
  trap - INT TERM EXIT
  for pid in "${PIDS[@]}"; do kill "$pid" 2>/dev/null || true; done
  for pid in "${PIDS[@]}"; do wait "$pid" 2>/dev/null || true; done
}
trap cleanup INT TERM EXIT

wait_http() {  # url, timeout
  local url="$1" t0=$SECONDS
  until curl -sf -o /dev/null --max-time 2 "$url"; do
    (( SECONDS - t0 < ${2:-600} )) || { echo "ERROR: $url did not answer"; exit 1; }
    sleep 1
  done
}

if [[ "$COMFY_EXTERNAL" == "1" ]]; then
  echo "== ComfyUI :$COMFY_PORT (instance existante attachée, aucun second worker)"
  # An external worker was not launched by Riverfield: inspect its effective
  # configuration read-only. We never stop, restart or modify it.
  if ! bash "$RIVERFIELD_DIR/local/audit-external-comfy.sh" --port "$COMFY_PORT" >&2; then
    echo "WARNING: the attached ComfyUI is missing historical gfx1151 protections; long H3 runs are not protected." >&2
  fi
else
  echo "== ComfyUI :$COMFY_PORT (ROCm 10.1, starts on demand)"
fi
# Acknowledge /free completion before Riverfield reloads its managed llama.cpp model.
mkdir -p "$COMFYUI/custom_nodes/riverfield-memory-bridge"
cp "$RIVERFIELD_DIR/local/riverfield-memory-bridge/__init__.py" "$COMFYUI/custom_nodes/riverfield-memory-bridge/__init__.py"
# Attention : plus de --use-split-cross-attention global. Ce mode calcule la matrice
# d'attention complète (O(tokens²) par tête) : à 8 s de vidéo H3 il demande des centaines de
# Go et tue la machine (runs "lost" à 0.8 MP / 8 s). Le plantage SDPA de ROCm 10.1 ne concerne
# que l'encodeur gemma4 de LTX-2.5 : le nœud custom_nodes/riverfield-gemma4-attn le force sur
# l'attention découpée, et tout le reste (H3, LTX, FLUX, Wan) garde le chemin flash linéaire.
# --cache-none : aucun cache de nœuds entre deux runs.
#
# --disable-dynamic-vram : DynamicVRAM / comfy-aimdo (actif par défaut depuis ComfyUI 0.34)
# est cassé sur les GPU AMD en ROCm : runs qui meurent sans traceback, machine figée, OOM
# alors que la mémoire est libre. Voir Comfy-Org/ComfyUI#16878 et #15255 (le rapport #15255
# décrit mot pour mot notre cas : h3_ref2va_int8 + TE qwen3vl_32b nvfp4 + VAE H3 « Staged »).
# Sur un iGPU Strix Halo c'est pire : aimdo croit avoir 112 Go de VRAM *en plus* des 122 Go
# de RAM alors que c'est la même mémoire, et il « commit » tout ce qu'il peut.
# --disable-pinned-memory : la mémoire pinned n'est pas swappable, et sur un iGPU elle ne
# sert à rien (aucun transfert PCIe) : elle empêche juste le noyau de récupérer la mémoire.
export PYTORCH_HIP_ALLOC_CONF="${PYTORCH_HIP_ALLOC_CONF:-expandable_segments:True}"
COMFY_PID_FILE="$LOG_DIR/comfy-worker.pid"
# An attached worker belongs to another process: never leave a stale ownership marker.
[[ "$COMFY_EXTERNAL" == "1" ]] && rm -f "$COMFY_PID_FILE"

# Échantillonneur mémoire : si ça retombe, on saura qui consomme quoi (RAM dispo, RSS du
# backend, GTT utilisé par le GPU). Écrit toutes les 5 s dans $LOG_DIR/mem.log.
(
  GTT=/sys/class/drm/card1/device/mem_info_gtt_used
  while sleep 5; do
    ts=$(date +%H:%M:%S)
    ram=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
    comfy_pid=$(cat "$COMFY_PID_FILE" 2>/dev/null || true)
    rss=$(awk '/VmRSS/{print int($2/1024)}' "/proc/$comfy_pid/status" 2>/dev/null || echo 0)
    gtt=$(awk '{print int($1/1048576)}' "$GTT" 2>/dev/null || echo 0)
    printf '%s ram_dispo=%sMB comfy_rss=%sMB gtt=%sMB\n' "$ts" "$ram" "$rss" "${gtt:-0}"
  done
) >> "$LOG_DIR/mem.log" &
PIDS+=($!)
echo "== comfy-api-proxy :$PROXY_PORT"
(
  proxy_pid=
  trap 'if [[ -n "$proxy_pid" ]]; then kill "$proxy_pid" 2>/dev/null || true; wait "$proxy_pid" 2>/dev/null || true; fi; exit 0' INT TERM
  while true; do
    comfy-api-proxy --comfyui "http://127.0.0.1:$COMFY_PORT" --port "$PROXY_PORT" --comfyui-base-dir "$COMFYUI" &
    proxy_pid=$!
    wait "$proxy_pid" || true
    printf 'comfy-api-proxy exited; retrying without stopping the gateway
'
    sleep 2
  done
) &
PIDS+=($!)
until (echo > "/dev/tcp/127.0.0.1/$PROXY_PORT") 2>/dev/null; do sleep 1; done
echo "== gateway :$GATEWAY_PORT"
RIVERFIELD_TOKEN="$RIVERFIELD_TOKEN" \
COMFYUI_URL="http://127.0.0.1:$COMFY_PORT" \
RIVERFIELD_COMFY_EXTERNAL="$COMFY_EXTERNAL" \
RIVERFIELD_MANAGED_COMFY_DIR="$COMFYUI" \
RIVERFIELD_MANAGED_COMFY_PID_FILE="$COMFY_PID_FILE" \
PROXY_URL="http://127.0.0.1:$PROXY_PORT" \
GATEWAY_PORT="$GATEWAY_PORT" \
python "$RIVERFIELD_DIR/infra/gateway.py" &
PIDS+=($!)
wait_http "http://127.0.0.1:$GATEWAY_PORT/health" 120

echo
echo "backend ready → COMFY_BASE_URL=http://127.0.0.1:$GATEWAY_PORT (already in .env)"
echo "web app      → ./run-web.sh  (http://127.0.0.1:3000)"
echo
wait "${PIDS[-1]}" || true
echo "the gateway exited; stopping its backend services"
