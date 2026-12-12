"""CPU tests for the targeted dispatch probe helpers (no model, no GPU).

    COMFY=/path/to/ComfyUI python3 local/test-dispatch-probe.py -v

Asserts the three properties the audit asked for: missing attributes stay distinguishable
from False, CombinedLinear-shaped objects never raise, and the record budget is per
(target, event) rather than a shared first-N-calls limit.
"""
from __future__ import annotations

import os
import sys
import unittest

COMFY = os.environ.get("COMFY", "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
sys.path.insert(0, COMFY)
os.environ["RIVERFIELD_TE_DISPATCH_PROBE"] = "1"

import comfy.ops as ops  # noqa: E402


class Fake:
    pass


@unittest.skipUnless(hasattr(ops, "_rf_ev"), "probe helpers not installed (patch not applied)")
class ProbeHelperTests(unittest.TestCase):
    def setUp(self):
        ops._RF_EVENTS.clear()
        ops._RF_TARGETS.clear()

    def test_missing_attributes_are_not_false(self):
        module = Fake()
        module._full_precision_mm = False
        view = ops._rf_module_view(module)
        self.assertIs(view["full_precision_mm"], False)
        self.assertEqual(view["comfy_force_forward"], "<missing>")
        self.assertEqual(view["weight_functions"], "<missing>")
        self.assertEqual(view["can_use_quantized_matmul"], "<missing>")
        self.assertIsNone(view["weight"])

    def test_budget_is_per_label_and_event(self):
        module = Fake()
        module._rf_target_label = "layer0.gate_proj"
        for _ in range(5):
            ops._rf_ev(module, "matmul", branch="x")
        self.assertEqual(ops._RF_EVENTS[("layer0.gate_proj", "matmul")], 2)

    def test_one_object_two_labels_get_separate_budgets(self):
        module = Fake()
        module._rf_target_label = "layer3.q_proj"
        module._rf_owner_label = "layer3.combined_qkv"
        ops._rf_ev(module, "matmul", branch="y")
        self.assertEqual(ops._RF_EVENTS[("layer3.q_proj", "matmul")], 1)
        self.assertEqual(ops._RF_EVENTS[("layer3.combined_qkv", "matmul")], 1)

    def test_unregistered_modules_are_silent(self):
        module = Fake()
        ops._rf_ev(module, "matmul", branch="z")
        self.assertEqual(ops._RF_EVENTS, {})

    def test_combined_linear_object_does_not_raise(self):
        combined = Fake()
        combined._rf_owner_label = "layer0.combined_gate_up"
        combined.linears = []
        combined._full_precision_mm = False
        combined._v_weight = None
        view = ops._rf_module_view(combined)
        self.assertEqual(view["can_use_quantized_matmul"], "<missing>")
        self.assertEqual(view["weight_functions"], "<missing>")
        self.assertIs(view["full_precision_mm"], False)

    def test_registration_names_only_the_targets(self):
        class Lin(Fake):
            pass

        class Layer(Fake):
            pass

        class Holder(Fake):
            pass

        model = Holder()
        model.layers = [Layer() for _ in range(8)]
        mlp = Holder()
        mlp.gate_proj, mlp.up_proj, mlp.down_proj = Lin(), Lin(), Lin()
        mlp.combined_gate_up = Lin()
        model.layers[0].mlp = mlp
        attn = Holder()
        attn.q_proj, attn.k_proj, attn.v_proj = Lin(), Lin(), Lin()
        attn.combined_qkv = Lin()
        model.layers[3].self_attn = attn
        transformer = Holder()
        transformer.model = model

        ops._rf_register_targets(transformer)
        self.assertEqual(sorted(ops._RF_TARGETS), [
            "layer0.combined_gate_up", "layer0.down_proj", "layer0.gate_proj",
            "layer0.up_proj", "layer3.combined_qkv", "layer3.q_proj"])


if __name__ == "__main__":
    unittest.main()
