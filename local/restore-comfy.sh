#!/usr/bin/env bash
# Remet dans ComfyUI tout ce qu'une mise à jour (ComfyUI-Manager, réinstallation) peut écraser.
#
#   ./local/restore-comfy.sh            # installe le pack depuis le registry s'il manque
#   ./local/restore-comfy.sh --dev      # lien symbolique vers la source comfy-nodes/ (développement)
#   COMFY_ROOT=/autre/ComfyUI ./local/restore-comfy.sh
#
# Ce qui est concerné :
#   - custom_nodes/riverfield-nodes : le pack RiverField, publié sur le registry sous l'id
#     `riverfield-nodes`. Une réinstallation de custom_nodes le supprime ; le script le
#     remet depuis l'artefact officiel (cdn.comfy.org), jamais depuis une copie locale.
#     En --dev, il pointe plutôt vers comfy-nodes/riverfield-comfy-nodes du dépôt, ce qui
#     évite de publier à chaque essai mais diverge de ce que voit un utilisateur.
#   - custom_nodes/comfyui-h3-sla-attention-rocm : clone de notre fork ai-joe-git ; le patch
#     Sol-Attn y est un commit, donc un `git pull` ne l'efface plus. Le script vérifie quand
#     même (un `origin` remis sur patientx ramènerait le kernel Triton).
#   - custom_nodes/LTX-2.5-Director : clone git que Manager met à jour ; le `git pull`
#     écrase le patch local.
#   - le patch du proxy (venv) est déjà réappliqué à chaque ./start.sh.
#
# Le script est idempotent : relancer ne casse rien.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"
COMFY="${COMFY_ROOT:-/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI}"
NODE_ID="riverfield-nodes"
NODE_VERSION="1.0.0"
PACK="$COMFY/custom_nodes/$NODE_ID"
DEV=0
[[ "${1:-}" == "--dev" ]] && DEV=1

if [[ ! -d "$COMFY/custom_nodes" ]]; then
  echo "ERROR: $COMFY/custom_nodes introuvable (COMFY_ROOT ?)" >&2
  exit 1
fi

# 1. le pack RiverField
for old in riverfield-comfy-nodes riverfield-h3-planner riverfield-ltx-planner riverfield-gemma4-attn; do
  rm -rf "$COMFY/custom_nodes/$old"
done

if (( DEV )); then
  rm -rf "$PACK"
  ln -sfn "$ROOT/comfy-nodes/riverfield-comfy-nodes" "$PACK"
  echo "lié  : $NODE_ID -> comfy-nodes/riverfield-comfy-nodes (mode développement)"
elif [[ -f "$PACK/__init__.py" ]]; then
  echo "ok   : $NODE_ID déjà installé ($(grep -m1 '^version' "$PACK/pyproject.toml" 2>/dev/null | cut -d'"' -f2))"
else
  tmp="$(mktemp -d)"
  if curl -fsSL -o "$tmp/node.zip" "https://cdn.comfy.org/ai-joe-git/$NODE_ID/$NODE_VERSION/node.zip"; then
    rm -rf "$PACK"
    mkdir -p "$PACK"
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/node.zip" "$PACK"
    echo "inst : $NODE_ID $NODE_VERSION depuis le registry"
  else
    echo "ERREUR: téléchargement du pack $NODE_ID impossible" >&2
  fi
  rm -rf "$tmp"
fi

python3 local/patch-h3-frame-endpoints.py "$COMFY" || echo "h3-endpoints : patch non appliqué (pack absent ou modifié)"

# 2. les patchs des packs tiers
python3 local/patch-h3-sla-solattn-v2.py "$COMFY" || echo "h3-sla : patch non appliqué (pack absent ou modifié)"
python3 local/patch-ltx-director-iclora.py "$COMFY" || echo "ltx-director : patch non appliqué (pack absent ou modifié)"

python3 local/sla-guard.py --check || echo "ATTENTION : le noeud SLA n'est pas patché, un long run peut figer le GPU"

echo
echo "redémarrer le backend pour recharger les nœuds : ./stop.sh && ./start.sh"
