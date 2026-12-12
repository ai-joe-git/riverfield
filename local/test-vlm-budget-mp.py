"""CPU tests for the per-reference megapixel budget of the VLM node."""
from __future__ import annotations

import unittest
from pathlib import Path

NODE = Path(__file__).resolve().parent.parent / "comfy-nodes/riverfield-comfy-nodes/nodes/h3_vlm_budget.py"


class Img:
    def __init__(self, h, w):
        self.shape = (1, h, w, 3)

    def __getitem__(self, _):
        return self


class Native:
    CANVAS_MULTIPLE = 32

    class _Out:
        def __init__(self, h, w):
            self.shape = (1, h, w, 3)

    @classmethod
    def _resize(cls, _img, w, h, _mode):
        return cls._Out(h, w)


def load():
    source = NODE.read_text()
    start = source.index("def _resize_for_megapixels(")
    end = source.index("def _resize_for_short_edge(")
    ns = {"native": Native}
    exec(compile(source[start:end], "node.py", "exec"), ns)  # noqa: S102
    return ns["_resize_for_megapixels"]


class MegapixelTests(unittest.TestCase):
    def setUp(self):
        self.fn = load()

    def area(self, out):
        return out.shape[1] * out.shape[2] / 1e6

    def test_square_reference_under_0_9_mp(self):
        out = self.fn(Img(1440, 1440), 0.9)
        self.assertLessEqual(self.area(out), 0.9)
        self.assertGreater(self.area(out), 0.75)
        self.assertAlmostEqual(out.shape[1] / out.shape[2], 1.0, places=2)

    def test_wide_reference_preserves_aspect(self):
        out = self.fn(Img(1088, 1920), 0.9)
        self.assertLessEqual(self.area(out), 0.9)
        self.assertLess(abs((out.shape[2] / out.shape[1]) / (1920 / 1088) - 1), 0.02)
        self.assertEqual(out.shape[1] % 32, 0)
        self.assertEqual(out.shape[2] % 32, 0)

    def test_never_upscales(self):
        img = Img(300, 400)
        self.assertIs(self.fn(img, 0.9), img)

    def test_zero_disables_the_budget(self):
        img = Img(1440, 1440)
        self.assertIs(self.fn(img, 0.0), img)

    def test_small_budget_stays_on_the_canvas_multiple(self):
        out = self.fn(Img(1088, 1920), 0.05)
        self.assertGreaterEqual(min(out.shape[1], out.shape[2]), 32)

    def test_two_aspects_get_independent_budgets(self):
        square = self.fn(Img(1440, 1440), 0.9)
        wide = self.fn(Img(1088, 1920), 0.9)
        for out in (square, wide):
            self.assertLessEqual(self.area(out), 0.9)


if __name__ == "__main__":
    unittest.main()
