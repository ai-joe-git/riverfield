#!/usr/bin/env bash
# Remet dans ComfyUI tout ce qu'une mise à jour (ComfyUI-Manager, réinstallation) peut écraser.
#
#   ./local/restore-comfy.sh            # installe les paquets RiverField depuis le registry
#   ./local/restore-comfy.sh --dev      # lien symbolique vers la source comfy-nodes/ (développement)
#   COMFY_ROOT=/autre/ComfyUI ./local/restore-comfy.sh
#
# Ce qui est concerné :
#   - custom_nodes/riverfield-nodes : le pack RiverField, publié sur le registry (id
#     `riverfield-nodes`). Une réinstallation de custom_nodes le supprime ; le script le
#     remet depuis l'artefact officiel (cdn.comfy.org), jamais depuis une copie locale.
#     En --dev, il pointe plutôt vers comfy-nodes/riverfield-comfy-nodes du dépôt, ce qui
#     évite de publier à chaque essai mais diverge de ce que voit un utilisateur.
#   - custom_nodes/riverfield-sla-attention : l'attention creuse H3 (id `riverfield-sla-attention`),
#     c'est-à-dire H3SLAAttentionROCM routé par comfy-kitchen sol_attn. C'est un paquet
#     publié, pas un patch : un `git pull` ou un update ne peut pas ramener le kernel Triton.
#   - custom_nodes/LTX-2.5-Director : clone git que Manager met à jour ; le `git pull`
#     écrase le patch local, réappliqué ici.
#   - le patch du proxy (venv) est déjà réappliqué à chaque ./start.sh.
#
# Le script est idempotent : relancer ne casse rien.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
ROOT="$PWD"
COMFY="${COMFY_ROOT:-/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI}"
DEV=0
[[ "${1:-}" == "--dev" ]] && DEV=1

if [[ ! -d "$COMFY/custom_nodes" ]]; then
  echo "ERROR: $COMFY/custom_nodes introuvable (COMFY_ROOT ?)" >&2
  exit 1
fi

install_from_registry() {  # id version destination
  local id="$1" version="$2" dest="$COMFY/custom_nodes/$3"
  if [[ -f "$dest/__init__.py" ]]; then
    echo "ok   : $id déjà installé"
    return 0
  fi
  local tmp; tmp="$(mktemp -d)"
  if curl -fsSL -o "$tmp/node.zip" "https://cdn.comfy.org/ai-joe-git/$id/$version/node.zip"; then
    rm -rf "$dest"; mkdir -p "$dest"
    python3 -c "import zipfile,sys; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2])" "$tmp/node.zip" "$dest" || { rm -rf "$tmp"; return 1; }
    echo "inst : $id $version depuis le registry"
  else
    echo "ERREUR: téléchargement de $id impossible" >&2
    rm -rf "$tmp"
    return 1
  fi
  rm -rf "$tmp"
  return 0
}

# 1. le pack principal : lien de développement ou artefact du registry
for old in riverfield-comfy-nodes riverfield-h3-planner riverfield-ltx-planner riverfield-gemma4-attn; do
  rm -rf "$COMFY/custom_nodes/$old"
done
if (( DEV )); then
  rm -rf "$COMFY/custom_nodes/riverfield-nodes"
  ln -sfn "$ROOT/comfy-nodes/riverfield-comfy-nodes" "$COMFY/custom_nodes/riverfield-nodes"
  echo "lié  : riverfield-nodes -> comfy-nodes/riverfield-comfy-nodes (mode développement)"
else
  if ! install_from_registry riverfield-nodes 1.1.0 riverfield-nodes; then
    rm -rf "$COMFY/custom_nodes/riverfield-nodes"
    ln -sfn "$ROOT/comfy-nodes/riverfield-comfy-nodes" "$COMFY/custom_nodes/riverfield-nodes"
    echo "fallback: riverfield-nodes 1.1.0 not in the registry; linked the local 1.1.0 source."
  fi
fi

# 2. l'attention creuse H3 : paquet publié, jamais un patch
rm -rf "$COMFY/custom_nodes/comfyui-h3-sla-attention-rocm"
install_from_registry riverfield-sla-attention 1.0.0 riverfield-sla-attention

python3 local/patch-h3-frame-endpoints.py "$COMFY" || echo "h3-endpoints : patch non appliqué (pack absent ou modifié)"
python3 local/patch-ltx-director-iclora.py "$COMFY" || echo "ltx-director : patch non appliqué (pack absent ou modifié)"
python3 local/patch-sla-diagnostics.py "$COMFY" || echo "sla-diagnostics : patch non appliqué (pack absent ou modifié)"
python3 local/patch-h3-conditioning-diagnostics.py "$COMFY" || echo "h3-conditioning-diagnostics : patch non appliqué (ComfyUI a changé)"
# Politique de calcul du text encoder H3 (W4A8 natif + extraction sélective des donateurs).
# Inerte par défaut : RIVERFIELD_TE_QUANTIZED_MM / RIVERFIELD_TE_W4A8_PREFILL / RIVERFIELD_TE_SELECTIVE_DONOR.
python3 local/patch-te-quantized-prefill.py "$COMFY" || echo "te-quantized-prefill : patch non appliqué (ComfyUI a changé)"

python3 local/sla-guard.py --check || echo "ATTENTION : l'attention creuse n'est pas sol_attn, un long run peut figer le GPU"

# Le pack doit fournir les nœuds du profil H3 optimisé ; l'artefact registry 1.0.0 ne les a pas.
if ! grep -q "def _rf_stage_timing\|class RiverFieldConditioningGuard" "$COMFY/custom_nodes/riverfield-nodes/nodes/h3_barrier.py" 2>/dev/null; then
  echo "ATTENTION : riverfield-nodes installé ne contient pas les barrières H3 (h3_barrier.py)."
  echo "            Profil H3 optimisé indisponible tant que le pack 1.1.0 n'est pas publié ;"
  echo "            utiliser ./local/restore-comfy.sh --dev en attendant."
fi

# Compare l'installation au contrat runtime/gfx1151-baseline.json : révisions ComfyUI,
# torch/ROCm, comfy-kitchen, nœuds, patches, flags de lancement et invariants de workflow.
# Une mise à jour qui perd un correctif gfx1151 doit échouer ici, pas pendant un long run.
python3 local/check-runtime-baseline.py || echo "ATTENTION : écart au baseline gfx1151 (voir docs/runtime-baseline-gfx1151.md)"

echo
echo "redémarrer le backend pour recharger les nœuds : ./stop.sh && ./start.sh"
