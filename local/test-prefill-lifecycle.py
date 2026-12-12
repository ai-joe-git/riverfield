"""CPU lifecycle tests for the native-W4A8 prefill policy.

Loads the policy helper block out of the patched `comfy/sd1_clip.py` (or a generated copy)
and exercises the exact conditions the audit named: disabled policy, foreign encoder,
patched weights, the second ModelPatcher application, idempotence, instance isolation, and
the vision tower.

    SRC=/tmp/opencode/sd1_clip-rf8.py python3 local/test-prefill-lifecycle.py -v
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

SRC = Path(os.environ.get("SRC", "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/comfy/sd1_clip.py"))


def load_helpers():
    source = SRC.read_text()
    start = source.index("_RF_H3_TE_MODEL_TYPES = ")
    end = source.index("class SDClipModel(torch.nn.Module, ClipTokenWeightEncoder):")
    ns = {}
    exec(compile(source[start:end], "sd1_clip.py", "exec"), ns)  # noqa: S102
    return ns


class Module:
    """Duck-typed stand-in for MixedPrecisionOps.Linear."""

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
        self.config = type("Cfg", (), {"num_hidden_layers": layers,
                                       "hidden_size": hidden,
                                       "intermediate_size": intermediate})()
        self._modules = []

    def add(self, module):
        self._modules.append(module)
        return module

    def modules(self):
        return list(self._modules)


class Transformer:
    def __init__(self, language, visual=None):
        self.model = language
        self.visual = visual

    def modules(self):
        return list(self.model.modules()) + (list(self.visual.modules()) if self.visual else [])


class Clip:
    def __init__(self, language, visual=None):
        self.transformer = Transformer(language, visual)


class PrefillLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["RIVERFIELD_LOG"] = self.tmp.name
        os.environ.pop("RIVERFIELD_TE_W4A8_PREFILL", None)
        self.ns = load_helpers()
        self.apply = self.ns["_rf_apply_prefill_policy"]

    def tearDown(self):
        self.tmp.cleanup()
        os.environ.pop("RIVERFIELD_LOG", None)
        os.environ.pop("RIVERFIELD_TE_W4A8_PREFILL", None)

    def enable(self, on=True):
        if on:
            Path(self.tmp.name, "te-policy.json").write_text(json.dumps({"prefill_w4a8": True}))
        else:
            Path(self.tmp.name, "te-policy.json").write_text(json.dumps({}))

    def records(self):
        path = Path(self.tmp.name, "te-policy-effective.jsonl")
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def h3(self):
        stack = Stack()
        module = stack.add(Module())
        return Clip(stack), module

    def test_disabled_policy_touches_nothing_and_records_nothing(self):
        clip, module = self.h3()
        self.enable(False)
        self.apply(clip)
        self.assertTrue(module.comfy_force_cast_weights)
        self.assertEqual(self.records(), [])

    def test_foreign_encoder_is_refused(self):
        clip, module = self.h3()
        clip.transformer.model = Stack(layers=24, hidden=2048, intermediate=6144)
        clip.transformer.model.add(module)
        self.enable()
        self.apply(clip)
        self.assertTrue(module.comfy_force_cast_weights, "a 4B stack must keep its casting")

    def test_only_asym_w4a8_is_touched(self):
        clip, target = self.h3()
        other = clip.transformer.model.add(Module(quant_format="int8_tensorwise"))
        no_layout = clip.transformer.model.add(Module(layout_type=None))
        self.enable()
        self.apply(clip)
        self.assertFalse(target.comfy_force_cast_weights)
        self.assertTrue(other.comfy_force_cast_weights)
        self.assertTrue(no_layout.comfy_force_cast_weights)

    def test_patched_weights_and_inactive_policy_are_refused(self):
        clip, active = self.h3()
        patched = clip.transformer.model.add(Module())
        patched.weight_function = [lambda w: w]
        full = clip.transformer.model.add(Module(full_precision_mm=True))
        self.enable()
        self.apply(clip)
        self.assertFalse(active.comfy_force_cast_weights)
        self.assertTrue(patched.comfy_force_cast_weights)
        self.assertTrue(full.comfy_force_cast_weights)

    def test_second_call_is_idempotent(self):
        clip, module = self.h3()
        self.enable()
        self.apply(clip)
        self.apply(clip)
        report = self.records()[-1]
        self.assertEqual(report["cleared"], 0)
        self.assertEqual(report["already"], 1)

    def test_second_model_patcher_application_clears_again(self):
        clip, module = self.h3()
        self.enable()
        self.apply(clip)
        module.comfy_force_cast_weights = True          # patcher re-stamps on reload
        self.apply(clip)                                 # a clone or a reload encodes again
        self.assertFalse(module.comfy_force_cast_weights, "the policy must not be one-shot")
        self.assertEqual(self.records()[-1]["cleared"], 1)

    def test_vision_tower_is_never_visited(self):
        stack = Stack()
        target = stack.add(Module())
        visual = Stack(layers=27, hidden=1152, intermediate=4304)
        visual_module = visual.add(Module())
        self.enable()
        self.apply(Clip(stack, visual))
        self.assertFalse(target.comfy_force_cast_weights)
        self.assertTrue(visual_module.comfy_force_cast_weights)

    def test_two_encoders_are_independent(self):
        clip_a, module_a = self.h3()
        clip_b, module_b = self.h3()
        self.enable()
        self.apply(clip_a)
        module_b.comfy_force_cast_weights = False        # already cleared for b, e.g. a clone
        self.apply(clip_b)
        self.assertFalse(module_a.comfy_force_cast_weights)
        self.assertFalse(module_b.comfy_force_cast_weights)

    def test_no_process_global_state_is_used(self):
        for name in ("_RF_PREFILL_DONE", "_RF_POLICY_STATE", "_RF_PREFILL"):
            self.assertNotIn(name, self.ns, name)


if __name__ == "__main__":
    unittest.main()
