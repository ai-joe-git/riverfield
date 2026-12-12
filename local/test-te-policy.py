"""CPU tests for the opt-in text-encoder compute policy.

Loads the helper block out of the patched `comfy/sd1_clip.py` and exercises it with a
temporary policy directory, so the default path is asserted to stay ComfyUI's.

    SRC=/tmp/opencode/sd1_clip-rf6.py python3 local/test-te-policy.py -v
"""
from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path

SRC = Path(os.environ.get("SRC", "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/comfy/sd1_clip.py"))


def load_policy():
    source = SRC.read_text()
    start = source.index("_RF_H3_TE_MODEL_TYPES = ")
    end = source.index("class SDClipModel(torch.nn.Module, ClipTokenWeightEncoder):")
    ns = {}
    exec(compile(source[start:end], "sd1_clip.py", "exec"), ns)  # noqa: S102
    return ns["_rf_full_precision_mm"]


class FakeModel:
    pass


def qwen35(model_type):
    cls = type("Qwen35_", (), {})
    cls.model_type = model_type
    return cls


class PolicyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["RIVERFIELD_LOG"] = self.tmp.name
        os.environ.pop("RIVERFIELD_TE_QUANTIZED_MM", None)
        os.environ.pop("RIVERFIELD_TE_QUANTIZED_MM_CLASS", None)
        self.fn = load_policy()
        self.quant = {"mixed_ops": True}

    def tearDown(self):
        self.tmp.cleanup()
        os.environ.pop("RIVERFIELD_LOG", None)

    def write_policy(self, payload):
        Path(self.tmp.name, "te-policy.json").write_text(json.dumps(payload))

    def records(self):
        path = Path(self.tmp.name, "te-policy-effective.jsonl")
        if not path.exists():
            return []
        return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

    def test_default_keeps_comfyui_behaviour(self):
        self.assertTrue(self.fn(self.quant, qwen35("qwen35_27b")))
        self.assertEqual(self.records()[-1]["reason"], "policy off")
        self.assertTrue(self.records()[-1]["effective_full_precision_mm"])

    def test_policy_off_by_default_without_quant_metadata(self):
        self.write_policy({"quantized_mm": True})
        self.assertTrue(self.fn(None, qwen35("qwen35_27b")))
        self.assertEqual(self.records()[-1]["reason"], "no quantization metadata")

    def test_applies_to_the_h3_qwen_encoder(self):
        self.write_policy({"quantized_mm": True})
        self.assertFalse(self.fn(self.quant, qwen35("qwen35_27b")))
        record = self.records()[-1]
        self.assertEqual(record["model_type"], "qwen35_27b")
        self.assertFalse(record["effective_full_precision_mm"])
        self.assertEqual(record["reason"], "applied")

    def test_other_qwen35_sizes_keep_full_precision(self):
        self.write_policy({"quantized_mm": True})
        for model_type in ("qwen35_08b", "qwen35_2b", "qwen35_4b", "qwen35_9b"):
            self.assertTrue(self.fn(self.quant, qwen35(model_type)), model_type)
            self.assertEqual(self.records()[-1]["reason"],
                             f"model_type {model_type} is not the H3 Qwen encoder")

    def test_other_encoders_keep_full_precision(self):
        self.write_policy({"quantized_mm": True})
        other = type("MiniMaxQwen3VL", (), {"model_type": "qwen3vl_32b"})
        self.assertTrue(self.fn(self.quant, other))
        self.assertIn("not a Qwen35", self.records()[-1]["reason"])

    def test_environment_switch_and_explicit_class_override(self):
        os.environ["RIVERFIELD_TE_QUANTIZED_MM"] = "1"
        os.environ["RIVERFIELD_TE_QUANTIZED_MM_CLASS"] = "qwen35_9b"
        self.assertFalse(self.fn(self.quant, qwen35("qwen35_9b")))
        self.assertTrue(self.fn(self.quant, qwen35("qwen35_4b")))

    def test_decision_is_recorded_every_time(self):
        self.write_policy({"quantized_mm": True})
        self.fn(self.quant, qwen35("qwen35_27b"))
        self.fn(self.quant, qwen35("qwen35_27b"))
        records = self.records()
        self.assertEqual(len(records), 2)
        self.assertTrue(all("at" in record for record in records))


if __name__ == "__main__":
    unittest.main()
