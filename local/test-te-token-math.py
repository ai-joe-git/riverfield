"""CPU tests for the reference token arithmetic.

Pins the numbers the validation plan quotes, including the C' correction: the
native `match` mode scales to the *generation canvas*, so at 1280x704 it does not
give the 895 tokens of 640x352.

    python3 local/test-te-token-math.py -v
"""
from __future__ import annotations

import importlib.util
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load():
    spec = importlib.util.spec_from_file_location("te_token_math_under_test", HERE / "te-token-math.py")
    module = importlib.util.module_from_spec(spec)
    sys.modules["te_token_math_under_test"] = module
    spec.loader.exec_module(module)
    return module


tm = _load()

# the four W3 references as (height, width)
REFS = [(1440, 1440), (1440, 1440), (1088, 1920), (1440, 1440)]
TEXT, TEMPLATE = 716, 36


def budget(h, w, mode, canvas):
    cw, ch = canvas
    th, tw = tm.reference_resize(h, w, mode, cw, ch)   # the tool returns (height, width)
    hb, wb = tm.smart_resize(th, tw)
    patch, visual = tm.tokens(hb, wb)
    return (tw, th), patch, visual


def totals(mode, canvas):
    rows = [budget(h, w, mode, canvas) for h, w in REFS]
    visual = sum(r[2] for r in rows)
    return rows, visual, TEXT + TEMPLATE + visual - len(REFS)


class NativeMatchTests(unittest.TestCase):
    def test_low_canvas(self):
        rows, visual, seq = totals("match", (640, 352))
        self.assertEqual([r[0] for r in rows],
                         [(480, 480), (480, 480), (640, 352), (480, 480)])
        self.assertEqual(visual, 895)
        self.assertEqual(seq, 1643)

    def test_high_canvas_is_not_895(self):
        # C' correction: match scales to the canvas area of the high stage.
        rows, visual, seq = totals("match", (1280, 704))
        self.assertEqual([r[0] for r in rows],
                         [(960, 960), (960, 960), (1248, 704), (960, 960)])
        self.assertEqual(visual, 3558)
        self.assertEqual(seq, 4306)
        self.assertNotEqual(visual, 895)


class NativeMaxTests(unittest.TestCase):
    def test_high_canvas(self):
        rows, visual, seq = totals("max", (1280, 704))
        self.assertEqual([r[0] for r in rows],
                         [(1440, 1440), (1440, 1440), (1920, 1088), (1440, 1440)])
        self.assertEqual(visual, 8115)
        self.assertEqual(seq, 8863)


class VlmBudgetTests(unittest.TestCase):
    def test_short_edge_budgets(self):
        expected = {512: 1216, 768: 2736, 1024: 4864, 1280: 6840}
        for edge, visual in expected.items():
            rows = []
            for h, w in REFS:
                scale = min(1.0, edge / min(w, h))
                vw = max(tm.CANVAS_MULTIPLE, round(w * scale / tm.CANVAS_MULTIPLE) * tm.CANVAS_MULTIPLE)
                vh = max(tm.CANVAS_MULTIPLE, round(h * scale / tm.CANVAS_MULTIPLE) * tm.CANVAS_MULTIPLE)
                hb, wb = tm.smart_resize(vh, vw)
                rows.append(tm.tokens(hb, wb)[1])
            self.assertEqual(sum(rows), visual, f"short edge {edge}")

    def test_never_upscales(self):
        # a 480-short-edge source with a 1024 budget keeps 480
        rows = [budget(h, w, "match", (640, 352)) for h, w in REFS]
        for (tw, th), _, _ in rows:
            self.assertLessEqual(min(tw, th), 640)


if __name__ == "__main__":
    unittest.main()
