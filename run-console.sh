#!/usr/bin/env bash
# RiverFlash Console (maintained in its own checkout, default ~/riverflash) on
# http://127.0.0.1:8790. ./start.sh starts it with the backend/web/MCP and ./stop.sh stops it.
#
# The console is local-only and reads Riverfield's scheduler API at RIVERFIELD_URL.
# Configuration: RIVERFIELD_CONSOLE_DIR, RIVERFIELD_CONSOLE_PORT, RIVERFIELD_CONSOLE_HOST (.env).
set -Eeuo pipefail
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [[ -f .env ]]; then
    set -a
    # shellcheck disable=SC1091
    source .env
    set +a
fi
CONSOLE_DIR="${RIVERFIELD_CONSOLE_DIR:-/home/zardoz/riverflash}"
CONSOLE_PORT="${RIVERFIELD_CONSOLE_PORT:-8790}"
CONSOLE_HOST="${RIVERFIELD_CONSOLE_HOST:-127.0.0.1}"
CONSOLE_ENTRY="$CONSOLE_DIR/console/riverflash_console.py"
[[ -f "$CONSOLE_ENTRY" ]] || {
    echo "ERROR: RiverFlash Console introuvable ($CONSOLE_ENTRY). Clone le dépôt RiverFlash ou définis RIVERFIELD_CONSOLE_DIR dans .env" >&2
    exit 1
}

# Run from the console checkout: local/service-lifecycle.sh identifies the console process by
# cwd == RIVERFIELD_CONSOLE_DIR and the console/riverflash_console.py entry, so start.sh adopts
# a live console and stop.sh stops only this one.
cd "$CONSOLE_DIR"
exec python3 console/riverflash_console.py \
    --host "$CONSOLE_HOST" --port "$CONSOLE_PORT" \
    --riverfield "${RIVERFIELD_URL:-http://127.0.0.1:3100}"
