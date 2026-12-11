#!/usr/bin/env bash
# Install the pinned DWD UltraFrame pack and apply the ROCm decode patch.
# Usage: ./install-dwd-ultraframe.sh /path/to/ComfyUI
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
comfy="${1:-${COMFYUI_DIR:-}}"
if [ -z "$comfy" ] || [ ! -d "$comfy/custom_nodes" ]; then
  echo "usage: $0 /path/to/ComfyUI" >&2
  exit 2
fi

pack="$comfy/custom_nodes/ComfyUI-DWD-UltraFrame"
if [ ! -d "$pack/.git" ]; then
  git clone https://github.com/Relic-Studios/ComfyUI-DWD-UltraFrame.git "$pack"
fi

git -C "$pack" fetch origin
git -C "$pack" checkout f3eab37

patch="$here/dwd-ultraframe-rocm-sol-dtype.patch"
if git -C "$pack" apply --reverse --check "$patch" 2>/dev/null; then
  echo "ROCm patch already applied."
elif git -C "$pack" apply --check "$patch"; then
  git -C "$pack" apply "$patch"
  echo "ROCm patch applied."
else
  echo "The pack changed upstream: the patch no longer applies cleanly." >&2
  echo "Inspect $pack/dwd_runtime/sol_h3.py against patches/README.md." >&2
  exit 1
fi

cat <<EOF

Pack ready at $pack

Models:
  cd "$pack"
  python download_models.py --comfy "$comfy" --all

Then add the three RiverField files listed in $here/README.md
(PLATO vision key, heretic text encoder, lynn light VAE).

Restart ComfyUI and RiverField. The h3-dwd-* apps appear in Video.
EOF
