"""CPU tests for the W4A8 benchmark's pure logic.

No GPU, no model loading beyond the safetensors header, no comfy-kitchen import.

    python3 local/test-bench-te-w4a8.py -v
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load(name: str, filename: str):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


bench = _load("bench_te_w4a8_under_test", "bench-te-w4a8.py")


class ScheduleTests(unittest.TestCase):
    def test_every_block_is_a_palindrome(self):
        block = bench.abba_schedule(bench.PATHS, 1)
        self.assertEqual(block, bench.PATHS + list(reversed(bench.PATHS)))
        self.assertEqual(block, list(reversed(block)))

    def test_each_path_twice_per_block(self):
        block = bench.abba_schedule(bench.PATHS, 1)
        for path in bench.PATHS:
            self.assertEqual(block.count(path), 2, path)

    def test_each_path_sees_an_early_and_a_late_slot(self):
        block = bench.abba_schedule(bench.PATHS, 1)
        half = len(block) // 2
        self.assertEqual(block[:half], bench.PATHS)
        self.assertEqual(block[half:], list(reversed(bench.PATHS)))

    def test_reps_control_the_block_count(self):
        self.assertEqual(bench.blocks_for_reps(1), 1)
        self.assertEqual(bench.blocks_for_reps(2), 1)
        self.assertEqual(bench.blocks_for_reps(3), 2)
        self.assertEqual(bench.blocks_for_reps(4), 2)
        self.assertEqual(bench.blocks_for_reps(5), 3)
        # every path is measured exactly 2*blocks times, and that is what is reported
        for path in bench.PATHS:
            self.assertEqual(bench.abba_schedule(bench.PATHS, bench.blocks_for_reps(5)).count(path), 6)


class ErrorClassificationTests(unittest.TestCase):
    def test_fatal_hip_failure(self):
        exc = RuntimeError("CUDA error: unspecified launch failure (hipErrorLaunchFailure)")
        self.assertEqual(bench.classify_error(exc), "fatal")

    def test_accelerator_error_is_fatal(self):
        class AcceleratorError(RuntimeError):
            pass
        self.assertEqual(bench.classify_error(AcceleratorError("boom")), "fatal")

    def test_out_of_memory_is_fatal(self):
        self.assertEqual(bench.classify_error(RuntimeError("HIP out of memory")), "fatal")

    def test_unsupported_operator_is_not_fatal(self):
        for exc in (NotImplementedError("not implemented for this layout"),
                    RuntimeError("unsupported dtype"),
                    RuntimeError("No capable backend for w4a8_int8_linear")):
            self.assertEqual(bench.classify_error(exc), "unsupported", str(exc))

    def test_unknown_is_treated_as_fatal(self):
        self.assertEqual(bench.classify_error(ValueError("something else")), "fatal")


class CheckpointTests(unittest.TestCase):
    def test_real_checkpoint_matches_the_operand_contract(self):
        self.assertEqual(bench.verify_metadata(bench.CKPT), [])

    def test_expectations_are_the_packed_layout(self):
        exp = bench.checkpoint_expectations()
        self.assertEqual(exp[".weight"], ("I8", [bench.N, bench.K // 2]))
        self.assertEqual(exp[".weight_s_rel"], ("F8_E4M3", [bench.N, bench.K // 16]))
        self.assertEqual(exp[".weight_s_channel"], ("F32", [bench.N]))
        self.assertEqual(exp[".weight_codebook"], ("F32", [16]))

    def test_comfy_quant_metadata_matches(self):
        header = bench.read_header(bench.CKPT)
        entry = header[bench.PREFIX + ".comfy_quant"]
        with bench.CKPT.open("rb") as f:
            import struct
            length = struct.unpack("<Q", f.read(8))[0]
            start, stop = entry["data_offsets"]
            f.seek(8 + length + start)          # data starts after the 8-byte length and the header
            meta = json.loads(f.read(stop - start))
        self.assertEqual(meta["format"], "asym_w4a8_int8")
        self.assertEqual(meta["group_size"], bench.GROUP_SIZE)
        self.assertEqual(meta["convrot_groupsize"], bench.CONVROT)


class PlanTests(unittest.TestCase):
    def test_gate_projection_flops(self):
        p = bench.plan()
        row = next(r for r in p["cases"] if r["M"] == 1643)
        self.assertAlmostEqual(row["tflops"], 0.293, places=3)
        self.assertAlmostEqual(row["tflops"] * 64, 18.74, places=1)

    def test_m_sweep_spans_gemv_and_gemm(self):
        p = bench.plan()
        self.assertTrue(next(r for r in p["cases"] if r["M"] == 1)["gemv"])
        self.assertFalse(next(r for r in p["cases"] if r["M"] == 128)["gemv"])

    def test_no_synthetic_int8_weights_left(self):
        # the audited defect: randint(0, 256, dtype=int8) is out of range and the
        # benchmark must not fabricate quantised operands at all any more
        source = (HERE / "bench-te-w4a8.py").read_text()
        self.assertNotIn("randint(0, 256", source)
        self.assertNotIn("_make_operands", source)


class LeaseTests(unittest.TestCase):
    def test_a_live_foreign_owner_blocks(self):
        lease = bench.Lease("test")
        path = Path("/tmp/opencode/bench-test-lease.json")
        path.parent.mkdir(parents=True, exist_ok=True)
        lease.path = path
        path.write_text(json.dumps({"owner": "other", "owner_pid": os.getpid() + 1,
                                    "label": "x", "expires_at": 0, "prompt_id": None}))
        try:
            self.assertIsNotNone(lease.held_by_other())
        finally:
            path.unlink(missing_ok=True)

    def test_a_dead_owner_without_a_prompt_does_not_block(self):
        lease = bench.Lease("test")
        path = Path("/tmp/opencode/bench-test-lease2.json")
        path.parent.mkdir(parents=True, exist_ok=True)
        lease.path = path
        path.write_text(json.dumps({"owner": "dead", "owner_pid": 999_999,
                                    "label": "x", "expires_at": 0, "prompt_id": None}))
        try:
            self.assertIsNone(lease.held_by_other())
        finally:
            path.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
