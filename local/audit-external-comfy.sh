#!/usr/bin/env bash
# Read-only effective-configuration preflight for an externally owned ComfyUI.
#
# This never starts, stops, signals or modifies the worker. It only reads
# /proc/<pid>/cmdline and /proc/<pid>/environ and reports whether the historical
# gfx1151 protections are present. Exit 0 = compliant / not applicable,
# 2 = incompatible, 3 = unverifiable.
set -uo pipefail

port=""
pid=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --port) port="${2:-}"; shift 2 ;;
        --pid) pid="${2:-}"; shift 2 ;;
        *) echo "usage: $0 [--port 8189 | --pid PID]" >&2; exit 3 ;;
    esac
done

if [[ -z "$pid" && -n "$port" ]]; then
    rows=$(ss -ltnp "sport = :$port" 2>/dev/null || true)
    pid=$(sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' <<<"$rows" | head -1)
fi
if [[ -z "$pid" || ! -d "/proc/$pid" ]]; then
    echo "UNVERIFIABLE: no readable PID${port:+ for port $port}${pid:+ ($pid)}"
    exit 3
fi

# The AMD unified-memory policy only applies to gfx1151 (Strix Halo). Do not
# impose it on discrete NVIDIA/AMD or other iGPU workers.
gfx1151=0
if grep -q '^gfx_target_version 110501$' /sys/class/kfd/kfd/topology/nodes/*/properties 2>/dev/null; then
    gfx1151=1
elif command -v rocminfo >/dev/null 2>&1 && grep -q 'gfx1151' < <(rocminfo 2>/dev/null); then
    gfx1151=1
fi
if [[ "$gfx1151" != "1" ]]; then
    echo "PASS: PID $pid is not a detected gfx1151 unified-memory worker; AMD-specific policy not applicable."
    exit 0
fi

cmdline=$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)
envfile=$(tr '\0' '\n' < "/proc/$pid/environ" 2>/dev/null || true)
if [[ -z "$cmdline" ]]; then
    echo "UNVERIFIABLE: /proc/$pid/cmdline is not readable"
    exit 3
fi

has_env() { grep -qx "$1" <<<"$envfile"; }
has_flag() { [[ " $cmdline " == *" $1 "* ]]; }
missing=()

has_env "HSA_USE_SVM=0" || missing+=("HSA_USE_SVM=0")
has_env "HSA_ENABLE_SDMA=0" || missing+=("HSA_ENABLE_SDMA=0")
has_flag "--disable-dynamic-vram" || missing+=("--disable-dynamic-vram")
has_flag "--disable-pinned-memory" || missing+=("--disable-pinned-memory")
if has_flag "--use-split-cross-attention"; then
    missing+=("global --use-split-cross-attention present")
fi

echo "external ComfyUI PID $pid"
echo "  cmdline: $cmdline"
echo "  HSA_USE_SVM=$(grep -m1 '^HSA_USE_SVM=' <<<"$envfile" | cut -d= -f2- || echo missing)"
echo "  HSA_ENABLE_SDMA=$(grep -m1 '^HSA_ENABLE_SDMA=' <<<"$envfile" | cut -d= -f2- || echo missing)"
if ((${#missing[@]})); then
    echo "WARN: this externally owned worker is missing the historical gfx1151 protections:"
    printf '  - %s\n' "${missing[@]}"
    echo "WARN: Riverfield will not modify it. Long H3 runs may hit the historical ring-timeout path."
    exit 2
fi
echo "PASS: HSA_USE_SVM=0, HSA_ENABLE_SDMA=0, --disable-dynamic-vram and --disable-pinned-memory are active; no global split attention."
exit 0
