"""Regression tests for the consolidated H3 text-encoder production patches.

Loads the helpers out of the patched sources, so the tests exercise the shipped code and
not a copy of it. CPU only, no torch tensors required beyond the donor gather.

    COMFY=/path/to/ComfyUI python3 local/test-te-quantized-prefill.py -v

Covers:
  * the build-time gate: default on, opt-in off, H3-only, never for other encoders;
  * the forced-cast gate: env-gated, per-encode, no one-shot state, vision untouched,
    patcher-function modules protected, second ModelPatcher application handled;
  * the donor mapping: metadata order, negatives, duplicates, invalid rejection, and
    tensor equality with the old 4-D gather.
"""
from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path

COMFY = Path(os.environ.get("COMFY", "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI"))
SD1 = COMFY / "comfy/sd1_clip.py"
NODES = COMFY / "custom_nodes/comfyui-h3-text-encoders/nodes.py"


def load_sd1_helpers():
    source = SD1.read_text()
    start = source.index("import logging as _rf_logging")
    end = source.index("class SDClipModel(torch.nn.Module, ClipTokenWeightEncoder):")
    ns = {}
    exec(compile(source[start:end], "sd1_clip.py", "exec"), ns)  # noqa: S102
    return ns


def load_donor_helper():
    source = NODES.read_text()
    start = source.index("def _donor_selection(")
    end = source.index("def _lora_delta_hook(")
    ns = {}
    exec(compile(source[start:end], "nodes.py", "exec"), ns)  # noqa: S102
    return ns["_donor_selection"]


class Module:
    def __init__(self, quant_format="asym_w4a8_int8", full_precision_mm=False,
                 force_cast=True, layout_type="AsymW4A8Int8Layout"):
        self.quant_format = quant_format
        self.layout_type = layout_type
        self._full_precision_mm = full_precision_mm
        self.comfy_force_cast_weights = force_cast
        self.weight_function = []
        self.bias_function = []


class Stack:
    def __init__(self, layers=64, hidden=5120, intermediate=17408):
        self.config = type("Cfg", (), {"num_hidden_layers": layers, "hidden_size": hidden,
                                       "intermediate_size": intermediate})()
        self._modules = []

    def add(self, module):
        self._modules.append(module)
        return module

    def modules(self):
        return list(self._modules)


class Clip:
    def __init__(self, language, visual=None):
        self.transformer = type("T", (), {})()
        self.transformer.model = language
        self.transformer.visual = visual


def qwen35(model_type="qwen35_27b"):
    cls = type("Qwen35_", (), {})
    cls.model_type = model_type
    return cls


class GateTests(unittest.TestCase):
    """The build-time gate, via RIVERFIELD_TE_QUANTIZED_MM."""

    def setUp(self):
        os.environ.pop("RIVERFIELD_TE_QUANTIZED_MM", None)
        self.ns = load_sd1_helpers()
        self.fn = self.ns["_rf_te_full_precision_mm"]
        self.quant = {"mixed_ops": True}

    def tearDown(self):
        os.environ.pop("RIVERFIELD_TE_QUANTIZED_MM", None)

    def test_default_keeps_comfyui_behaviour(self):
        self.assertTrue(self.fn(self.quant, qwen35()))

    def test_opt_in_opens_the_gate_for_the_h3_encoder(self):
        os.environ["RIVERFIELD_TE_QUANTIZED_MM"] = "1"
        self.assertFalse(self.fn(self.quant, qwen35()))

    def test_other_qwen35_sizes_are_refused(self):
        os.environ["RIVERFIELD_TE_QUANTIZED_MM"] = "1"
        for model_type in ("qwen35_08b", "qwen35_2b", "qwen35_4b", "qwen35_9b"):
            self.assertTrue(self.fn(self.quant, qwen35(model_type)), model_type)

    def test_other_encoders_and_missing_metadata_are_refused(self):
        os.environ["RIVERFIELD_TE_QUANTIZED_MM"] = "1"
        other = type("MiniMaxQwen3VL", (), {"model_type": "qwen3vl_32b"})
        self.assertTrue(self.fn(self.quant, other))
        self.assertTrue(self.fn(None, qwen35()))


class ForcedCastTests(unittest.TestCase):
    """The run-time gate, via RIVERFIELD_TE_W4A8_PREFILL."""

    def setUp(self):
        os.environ.pop("RIVERFIELD_TE_W4A8_PREFILL", None)
        os.environ.pop("RIVERFIELD_TE_QUANTIZED_MM", None)
        self.ns = load_sd1_helpers()
        self.apply = self.ns["_rf_te_apply_prefill_policy"]

    def tearDown(self):
        for name in ("RIVERFIELD_TE_W4A8_PREFILL", "RIVERFIELD_TE_QUANTIZED_MM"):
            os.environ.pop(name, None)

    def h3(self):
        stack = Stack()
        return Clip(stack), stack.add(Module())

    def test_disabled_policy_touches_nothing(self):
        clip, module = self.h3()
        self.apply(clip)
        self.assertTrue(module.comfy_force_cast_weights)

    def test_foreign_encoder_is_refused(self):
        stack = Stack(layers=24, hidden=2048, intermediate=6144)
        module = stack.add(Module())
        os.environ["RIVERFIELD_TE_W4A8_PREFILL"] = "1"
        self.apply(Clip(stack))
        self.assertTrue(module.comfy_force_cast_weights)

    def test_only_asym_w4a8_with_an_active_quantized_policy_is_touched(self):
        clip, target = self.h3()
        other = clip.transformer.model.add(Module(quant_format="int8_tensorwise"))
        no_layout = clip.transformer.model.add(Module(layout_type=None))
        full = clip.transformer.model.add(Module(full_precision_mm=True))
        patched = clip.transformer.model.add(Module())
        patched.weight_function = [lambda w: w]
        os.environ["RIVERFIELD_TE_W4A8_PREFILL"] = "1"
        self.apply(clip)
        self.assertFalse(target.comfy_force_cast_weights)
        for module in (other, no_layout, full, patched):
            self.assertTrue(module.comfy_force_cast_weights)

    def test_idempotent_and_not_one_shot(self):
        clip, module = self.h3()
        os.environ["RIVERFIELD_TE_W4A8_PREFILL"] = "1"
        self.apply(clip)
        self.apply(clip)
        self.assertFalse(module.comfy_force_cast_weights)
        module.comfy_force_cast_weights = True      # patcher re-stamps on reload/clone
        self.apply(clip)
        self.assertFalse(module.comfy_force_cast_weights)

    def test_vision_tower_is_never_visited(self):
        stack = Stack()
        target = stack.add(Module())
        visual = Stack(layers=27, hidden=1152, intermediate=4304)
        visual_module = visual.add(Module())
        os.environ["RIVERFIELD_TE_W4A8_PREFILL"] = "1"
        self.apply(Clip(stack, visual))
        self.assertFalse(target.comfy_force_cast_weights)
        self.assertTrue(visual_module.comfy_force_cast_weights)

    def test_no_process_global_state(self):
        for name in ("_RF_PREFILL_DONE", "_RF_POLICY_STATE", "_RF_TE_PREFILL_DONE"):
            self.assertNotIn(name, self.ns, name)


class DonorTests(unittest.TestCase):
    def setUp(self):
        self.fn = load_donor_helper()

    def test_metadata_order_and_negatives(self):
        positions, layers = self.fn([0, -2, -10, -20, -32], 65)
        self.assertEqual(layers, [0, 33, 45, 55, 63])
        self.assertEqual(positions, [0, 4, 3, 2, 1])

    def test_duplicates_keep_the_metadata_order(self):
        positions, layers = self.fn([0, 0, 5], 65)
        self.assertEqual(layers, [0, 5])
        self.assertEqual(positions, [0, 0, 1])

    def test_invalid_index_is_rejected(self):
        for bad in ([99], [-99]):
            with self.assertRaises(ValueError):
                self.fn(bad, 65)

    def test_gather_equivalence(self):
        import torch
        raw = [0, -2, -10, -20, -32]
        positions, layers = self.fn(raw, 65)
        stack = torch.arange(65, dtype=torch.float32).view(1, 65, 1, 1).expand(1, 65, 3, 4).clone()
        old = torch.cat([stack[:, li] for li in raw], dim=-1)
        selective = stack[:, layers]
        new = torch.cat([selective[:, p] for p in positions], dim=-1)
        self.assertTrue(torch.equal(old, new))


if __name__ == "__main__":
    unittest.main()
