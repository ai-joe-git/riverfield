"""CPU tests for the selective donor-layer mapping.

The helper is extracted from the patched node source so the test exercises the real
code, not a copy of it.

    python3 local/test-donor-selection.py -v
"""
from __future__ import annotations

import unittest
from pathlib import Path

import os
NODE = Path(os.environ.get("NODES_SRC",
    "/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/custom_nodes/"
    "comfyui-h3-text-encoders/nodes.py"))


def load_helper():
    source = NODE.read_text()
    start = source.index("def _donor_positions(")
    end = source.index("def _lora_delta_hook(")
    ns = {}
    exec(compile(source[start:end], "nodes.py", "exec"), ns)  # noqa: S102
    return ns["_donor_positions"]


class DonorMappingTests(unittest.TestCase):
    def setUp(self):
        self.fn = load_helper()

    def test_metadata_order_is_preserved_and_negatives_resolve(self):
        positions, layers = self.fn([0, -2, -10, -20, -32], 65)
        self.assertEqual(layers, [0, 33, 45, 55, 63])
        # metadata order [0, 63, 55, 45, 33] -> positions in the ascending stack
        self.assertEqual(positions, [0, 4, 3, 2, 1])

    def test_positive_indices(self):
        positions, layers = self.fn([0, 32, 54], 65)
        self.assertEqual(layers, [0, 32, 54])
        self.assertEqual(positions, [0, 1, 2])

    def test_duplicates_are_collapsed_but_order_kept(self):
        positions, layers = self.fn([0, 0, 5], 65)
        self.assertEqual(layers, [0, 5])
        self.assertEqual(positions, [0, 0, 1])

    def test_out_of_range_is_dropped(self):
        positions, layers = self.fn([70, -70], 65)
        self.assertEqual(layers, [])
        self.assertEqual(positions, [])

    def test_entries_64(self):
        positions, layers = self.fn([-1], 64)
        self.assertEqual(layers, [63])
        self.assertEqual(positions, [0])

    def test_gather_by_position_equals_gather_by_absolute(self):
        import torch
        entries, seq, hidden = 65, 3, 4
        stack = torch.arange(entries, dtype=torch.float32).view(1, entries, 1, 1)
        stack = stack.expand(1, entries, seq, hidden).clone()
        raw = [0, -2, -10, -20, -32]
        positions, layers = self.fn(raw, entries)
        old = torch.cat([stack[:, li] for li in raw], dim=-1)      # the "all" stack
        selective = stack[:, layers]                              # what the model now returns
        new = torch.cat([selective[:, p] for p in positions], dim=-1)
        self.assertEqual(tuple(selective.shape), (1, len(layers), seq, hidden))
        self.assertTrue(torch.equal(old, new), "selective gather must reproduce the old tensor")


if __name__ == "__main__":
    unittest.main()
