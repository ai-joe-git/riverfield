#!/usr/bin/env bash
# Stop this checkout's studio processes and wait for graceful shutdown.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
# shellcheck source=local/service-lifecycle.sh
source ./local/service-lifecycle.sh
if [[ -f "$RIVERFIELD_ROOT/.env" ]]; then
    source "$RIVERFIELD_ROOT/.env"
fi
mkdir -p "$RIVERFIELD_LOG"
exec > >(tee -a "$RIVERFIELD_LOG/stop.log") 2>&1
service_lock || { printf 'Une autre commande Riverfield est encore en cours.\n' >&2; exit 1; }

declare -A stopping=()
failed=0
for name in console mcp web backend; do
    port=$(service_port "$name")
    rows=$(listener_rows "$port") || { failed=1; continue; }
    if pid=$(listener_pid "$name" "$rows") || pid=$(saved_service_pid "$name"); then
        stopping[$name]=$pid
        kill -TERM "$pid" 2>/dev/null || true
    elif [[ -n "$rows" ]]; then
        printf 'Le port %s appartient à un autre service.\n' "$port"
    else
        rm -f "$RIVERFIELD_LOG/$name.pid"
    fi
done

deadline=$((SECONDS + 30))
for name in console mcp web backend; do
    pid=${stopping[$name]:-}
    [[ -n "$pid" ]] || continue
    while service_pid_matches "$name" "$pid" || { [[ "$name" == backend ]] && service_pid_matches gateway "$pid"; }; do
        if (( SECONDS >= deadline )); then
            printf 'Le service %s (PID %s) attend toujours son arrêt.\n' "$name" "$pid" >&2
            failed=1
            break
        fi
        sleep 0.2
    done
    if ! service_pid_matches "$name" "$pid" && { [[ "$name" != backend ]] || ! service_pid_matches gateway "$pid"; }; then
        rm -f "$RIVERFIELD_LOG/$name.pid"
        printf '%s arrêté.\n' "$name"
    fi
done

# A full stop also owns the GPU: stop the ComfyUI worker and its API proxy, whether the
# gateway spawned the worker or attached to one already listening. Only a process from the
# configured ComfyUI install is stopped; a foreign service is reported and left alone.
COMFY_PORT=""; PROXY_PORT=""; COMFY_DIR=""
if [[ -f "$RIVERFIELD_LOG/ports.env" ]]; then
    COMFY_PORT=$(sed -n 's/^COMFY_PORT=//p' "$RIVERFIELD_LOG/ports.env" | tail -1)
    PROXY_PORT=$(sed -n 's/^PROXY_PORT=//p' "$RIVERFIELD_LOG/ports.env" | tail -1)
    COMFY_DIR=$(sed -n 's/^COMFY_DIR=//p' "$RIVERFIELD_LOG/ports.env" | tail -1)
fi
: "${COMFY_PORT:=8189}"
: "${PROXY_PORT:=8190}"
: "${COMFY_DIR:=/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI}"

owned_comfy_pid() {
    local port="$1" rows pid cmd cwd managed
    rows=$(listener_rows "$port") || return 1
    [[ -n "$rows" && "$rows" =~ pid=([0-9]+) ]] || return 1
    pid=${BASH_REMATCH[1]}
    cmd=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || return 1
    [[ "$cmd" == *"main.py"* ]] || return 1
    cwd=$(readlink -e "/proc/$pid/cwd" 2>/dev/null) || return 1
    managed=$(readlink -e "$COMFY_DIR" 2>/dev/null) || return 1
    [[ "$cwd" == "$managed" ]] || return 1
    printf '%s\n' "$pid"
}

owned_proxy_pid() {
    local port="$1" rows pid exe
    rows=$(listener_rows "$port") || return 1
    [[ -n "$rows" && "$rows" =~ pid=([0-9]+) ]] || return 1
    pid=${BASH_REMATCH[1]}
    exe=$(readlink -e "/proc/$pid/exe" 2>/dev/null) || return 1
    [[ "${exe##*/}" == "comfy-api-proxy" ]] || return 1
    printf '%s\n' "$pid"
}

gpu_pids=()
if pid=$(owned_proxy_pid "$PROXY_PORT"); then gpu_pids+=("$pid"); fi
if pid=$(owned_comfy_pid "$COMFY_PORT"); then gpu_pids+=("$pid"); fi
for pid in "${gpu_pids[@]}"; do kill -TERM "$pid" 2>/dev/null || true; done
if [[ "${#gpu_pids[@]}" -eq 0 ]] && [[ -n "$(listener_rows "$COMFY_PORT")" ]]; then
    printf 'Le port %s est utilisé par un ComfyUI hors de cette installation : laissé en place.\n' "$COMFY_PORT"
fi

gpu_deadline=$((SECONDS + 20))
for pid in "${gpu_pids[@]}"; do
    while kill -0 "$pid" 2>/dev/null; do
        # A zombie is already stopped; its parent has simply not reaped it yet.
        [[ "$(awk '{print $3}' "/proc/$pid/stat" 2>/dev/null)" == "Z" ]] && break
        if (( SECONDS >= gpu_deadline )); then
            kill -KILL "$pid" 2>/dev/null || true
            printf 'ComfyUI (PID %s) forcé à l’arrêt.\n' "$pid" >&2
            break
        fi
        sleep 0.2
    done
done
rm -f "$RIVERFIELD_LOG/comfy-worker.pid"
[[ "${#gpu_pids[@]}" -gt 0 ]] && printf 'ComfyUI et son proxy arrêtés.\n'

exit "$failed"
