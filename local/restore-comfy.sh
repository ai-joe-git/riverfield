#!/usr/bin/env bash
# Remet dans ComfyUI tout ce qu'une mise à jour (ComfyUI-Manager, réinstallation) peut écraser.
#
#   ./local/restore-comfy.sh            # ComfyUI par défaut
#   COMFY_ROOT=/autre/ComfyUI ./local/restore-comfy.sh
#
# Ce qui est concerné :
#   - custom_nodes/riverfield-comfy-nodes : un LIEN SYMBOLIQUE vers la source du dépôt
#     comfy-nodes/riverfield-comfy-nodes. Plus de copie, donc plus de dérive entre ce qui
#     tourne et ce qui est versionné/publié ;
#   - custom_nodes/comfyui-h3-sla-attention-rocm et custom_nodes/LTX-2.5-Director : des clones
#     git que Manager met à jour ; le `git pull` écrase (ou refuse) les patchs locaux ;
#   - le patch du proxy (venv) est déjà réappliqué à chaque ./start.sh.
#
# Le script est idempotent : relancer ne casse rien.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"
COMFY="${COMFY_ROOT:-/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI}"

if [[ ! -d "$COMFY/custom_nodes" ]]; then
  echo "ERROR: $COMFY/custom_nodes introuvable (COMFY_ROOT ?)" >&2
  exit 1
fi

# 1. le pack RiverField : lien symbolique vers la source versionnée
for old in riverfield-comfy-nodes riverfield-h3-planner riverfield-ltx-planner riverfield-gemma4-attn; do
  rm -rf "$COMFY/custom_nodes/$old"
done
ln -sfn "$ROOT/comfy-nodes/riverfield-comfy-nodes" "$COMFY/custom_nodes/riverfield-comfy-nodes"
echo "lié  : riverfield-comfy-nodes -> comfy-nodes/riverfield-comfy-nodes"

python3 local/patch-h3-frame-endpoints.py "$COMFY" || echo "h3-endpoints : patch non appliqué (pack absent ou modifié)"

# 2. les patchs des packs tiers (idempotents, sauvegarde .orig-riverfield)
python3 local/patch-h3-sla-solattn-v2.py "$COMFY" || echo "h3-sla : patch non appliqué (pack absent ou modifié)"
python3 local/patch-ltx-director-iclora.py "$COMFY" || echo "ltx-director : patch non appliqué (pack absent ou modifié)"

python3 local/sla-guard.py --check || echo "ATTENTION : le noeud SLA n'est pas patché, un long run peut figer le GPU"

echo
echo "redémarrer le backend pour recharger les nœuds : ./stop.sh && ./start.sh"
