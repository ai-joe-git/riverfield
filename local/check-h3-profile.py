#!/usr/bin/env python3
"""Validate the H3 optimized execution profile against the repository and the install."""
from __future__ import annotations
import hashlib, json, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
PROFILE = ROOT / "profiles/h3-optimized.json"
REQUIRED_NODES = {"RiverFieldConditioningGuard", "RiverFieldConditioningRelease",
                  "RiverFieldH3Ref2VAVlmBudget"}
REQUIRED_ENV = {"RIVERFIELD_TE_QUANTIZED_MM": "1", "RIVERFIELD_TE_W4A8_PREFILL": "1",
                "RIVERFIELD_TE_SELECTIVE_DONOR": "1"}
problems = []
d = json.loads(PROFILE.read_text())
if d.get("baselineCommit") != "9c2da46":
    problems.append("baselineCommit")
if d["activation"]["variables"] != REQUIRED_ENV:
    problems.append("activation env")
for rel, meta in d["models"].items():
    if rel.startswith("_"):
        continue
    if not (COMFY / "models" / rel).is_file():
        problems.append(f"model missing: {rel}")
spec = json.loads((ROOT / d["graph"]["template"]).read_text())
graph = spec["graph"]
canonical = json.dumps(graph, sort_keys=True, separators=(",", ":"))
if hashlib.sha256(canonical.encode()).hexdigest() != d["graph"]["sha256"]:
    problems.append("graph sha256 does not match the template")
classes = {node.get("class_type") for node in graph.values()}
missing = REQUIRED_NODES - classes
if missing:
    problems.append(f"graph lacks nodes: {sorted(missing)}")
if any(spec["graph"]["14"]["inputs"].get("vlm_ref_size") != "768" for _ in [0]):
    problems.append("vlm budget is not 768")
if spec["graph"]["14"]["inputs"].get("ref_image_size") != "max":
    problems.append("reference VAE is not max")
if spec["graph"]["13"]["inputs"].get("prompt") != spec["graph"]["14"]["inputs"].get("prompt"):
    problems.append("low/high prompts differ")
if graph["8"]["inputs"].get("model") is None:
    problems.append("node 8 must keep the model (sigma schedules)")
if d["submission"].get("directPromptForbidden") is not True:
    problems.append("direct prompt submission is not forbidden by the profile")
installed = COMFY / "custom_nodes/riverfield-nodes/nodes"
have = {p.stem for p in installed.glob("*.py")} if installed.is_dir() else set()
if "h3_barrier" not in have:
    problems.append("installed pack predates the barrier nodes (release required)")
print(json.dumps({"ok": not problems, "problems": problems,
                  "installedPackHasBarrier": "h3_barrier" in have}, indent=1))
hard = [p for p in problems if p not in ("installed pack predates the barrier nodes (release required)",)]
if not have:
    hard.append("no installed riverfield-nodes pack")
print(json.dumps({"ready": not hard, "blocking": hard}, indent=1))
sys.exit(1 if problems else 0)
