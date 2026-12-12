"""CPU tests for the selective donor-layer mapping (metadata order, duplicates, bounds).

The helper is extracted from the patched node source, so the test exercises the real
code without importing ComfyUI.

    NODES_SRC=/tmp/opencode/nodes-donor2.py python3 local/test-donor-selection.py -v
    python3 local/test-donor-selection.py        # against the installed copy, once patched
"""
from __future__ import annotations

import os
import unittest
from pathlib import Path

NODE = Path(os.environ.get("NODES_SRC",
    "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/custom_nodes/"
    "comfyui-h3-text-encoders/nodes.py"))


def load_helper():
    source = NODE.read_text()
    start = source.index("def _donor_selection(")
    end = source.index("def _lora_delta_hook(")
    ns = {}
    exec(compile(source[start:end], "nodes.py", "exec"), ns)  # noqa: S102
    return ns["_donor_selection"]


class DonorMappingTests(unittest.TestCase):
    def setUp(self):
        self.fn = load_helper()

    def test_metadata_order_and_negatives(self):
        positions, layers = self.fn([0, -2, -10, -20, -32], 65)
        self.assertEqual(layers, [0, 33, 45, 55, 63])
        self.assertEqual(positions, [0, 4, 3, 2, 1])

    def test_positive_indices(self):
        positions, layers = self.fn([0, 32, 54], 65)
        self.assertEqual(layers, [0, 32, 54])
        self.assertEqual(positions, [0, 1, 2])

    def test_duplicates_keep_the_metadata_order(self):
        positions, layers = self.fn([0, 0, 5], 65)
        self.assertEqual(layers, [0, 5])
        self.assertEqual(positions, [0, 0, 1])

    def test_invalid_index_is_rejected(self):
        with self.assertRaises(ValueError):
            self.fn([99], 65)
        with self.assertRaises(ValueError):
            self.fn([-99], 65)

    def test_entries_64(self):
        positions, layers = self.fn([-1], 64)
        self.assertEqual(layers, [63])
        self.assertEqual(positions, [0])

    def test_stack_is_sized_by_unique_layers(self):
        import torch
        raw = [0, 0, 5]
        positions, layers = self.fn(raw, 65)
        # the model returns one state per unique layer, so the guard must use that
        self.assertEqual(len(layers), 2)
        stack = torch.arange(65, dtype=torch.float32).view(1, 65, 1, 1).expand(1, 65, 3, 2).clone()
        old = torch.cat([stack[:, li] for li in raw], dim=-1)
        selective = stack[:, layers]
        new = torch.cat([selective[:, p] for p in positions], dim=-1)
        self.assertEqual(tuple(selective.shape), (1, 2, 3, 2))
        self.assertTrue(torch.equal(old, new))

    def test_full_gather_equivalence(self):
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
