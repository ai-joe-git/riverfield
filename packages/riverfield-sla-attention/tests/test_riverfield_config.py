"""CPU-only tests for the RiverField sparse-call configuration.

    python3 tests/test_riverfield_config.py -v
"""
from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent.parent


def _load(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


cfg = _load("riverfield_config_under_test", HERE / "sla" / "riverfield_config.py")


class SparseDtypeTests(unittest.TestCase):
    def test_default_is_native(self):
        for value in (None, "", "  ", "native", "NONE", "auto", "off"):
            self.assertIsNone(cfg.resolve_sparse_dtype(value), value)

    def test_explicit_pins(self):
        self.assertIs(cfg.resolve_sparse_dtype("fp16"), torch.float16)
        self.assertIs(cfg.resolve_sparse_dtype("FLOAT16"), torch.float16)
        self.assertIs(cfg.resolve_sparse_dtype("bf16"), torch.bfloat16)
        self.assertIs(cfg.resolve_sparse_dtype("fp32"), torch.float32)

    def test_unknown_value_falls_back_to_native(self):
        self.assertIsNone(cfg.resolve_sparse_dtype("fp8"))
        self.assertIsNone(cfg.resolve_sparse_dtype("garbage"))

    def test_1_0_0_control_arm_is_reachable(self):
        # The forced FP16 path must stay selectable for the A/B comparison.
        self.assertIs(cfg.resolve_sparse_dtype("fp16"), torch.float16)


class TokenAugTests(unittest.TestCase):
    def test_default_is_off(self):
        for value in (None, "", "0", "-64", "abc"):
            self.assertEqual(cfg.resolve_token_aug(value), 0)

    def test_multiples_of_64(self):
        self.assertEqual(cfg.resolve_token_aug("64"), 64)
        self.assertEqual(cfg.resolve_token_aug("128"), 128)
        self.assertEqual(cfg.resolve_token_aug("256"), 256)

    def test_clamped_and_floored(self):
        self.assertEqual(cfg.resolve_token_aug("512"), 256)
        self.assertEqual(cfg.resolve_token_aug("100"), 64)
        self.assertEqual(cfg.resolve_token_aug("191"), 128)

    def test_token_aug_is_independent_of_dtype(self):
        # Enabling a dtype override must never enable token augmentation.
        self.assertIsNone(cfg.resolve_sparse_dtype("native"))
        self.assertEqual(cfg.resolve_token_aug(None), 0)


class DescribeTests(unittest.TestCase):
    def test_native_line(self):
        self.assertEqual(cfg.describe(None, 0), "dtype=native token_aug=0 tail=True")

    def test_fp16_control_line(self):
        self.assertEqual(cfg.describe(torch.float16, 128),
                         "dtype=float16 token_aug=128 tail=True")


if __name__ == "__main__":
    unittest.main()
