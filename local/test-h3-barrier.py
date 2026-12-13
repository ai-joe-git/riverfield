"""CPU regression tests for the conditioning-first barrier (h3_barrier.py).

Stubs ComfyUI's model management and the V3 io layer, then exercises the real node code:
residency classification, guard refusal, release refusal on memory or leftover models,
pass-through identity, nonce enforcement, cancellation/failure propagation and cache defeat.

    python3 local/test-h3-barrier.py -v
"""
from __future__ import annotations

import importlib.util
import sys
import types
import unittest
from pathlib import Path

NODE = Path(__file__).resolve().parent.parent / "comfy-nodes/riverfield-comfy-nodes/nodes/h3_barrier.py"


class FakeTorch(types.ModuleType):
    class cuda:
        available = True
        allocated = 0.0
        calls = []

        @classmethod
        def is_available(cls):
            return cls.available

        @classmethod
        def memory_allocated(cls):
            return cls.allocated

        @classmethod
        def empty_cache(cls):
            cls.calls.append("empty_cache")


class FakeBaseModel:
    pass


class Loaded:
    def __init__(self, inner):
        self.model = types.SimpleNamespace(model=inner)


class FakeMM(types.ModuleType):
    def __init__(self):
        super().__init__("comfy.model_management")
        self.current_loaded_models = []
        self.fail = None
        self.unloads = 0

    def unload_all_models(self):
        self.unloads += 1
        if self.fail:
            raise RuntimeError(self.fail)
        self.current_loaded_models = []


def io_marker(name):
    class Marker:
        def __init__(self, *a, **k):
            self.kwargs = k

        def __getattr__(self, item):
            return lambda *a, **k: self

    return Marker()


class FakeIO(types.ModuleType):
    class NodeOutput:
        def __init__(self, *args):
            self.values = args

        def __iter__(self):
            return iter(self.values)

        def __getitem__(self, index):
            return self.values[index]

        def __len__(self):
            return len(self.values)

    class ComfyNode:
        pass

    Schema = io_marker("Schema")


for _name in ("Int", "Float", "String", "Conditioning", "Latent"):
    setattr(FakeIO, _name, io_marker(_name))


def load_module():
    torch_mod = FakeTorch("torch")
    base_mod = types.ModuleType("comfy.model_base")
    base_mod.BaseModel = FakeBaseModel
    mm = FakeMM()
    io = FakeIO("comfy_api.latest.io")
    latest = types.ModuleType("comfy_api.latest")
    latest.io = io
    api = types.ModuleType("comfy_api")
    api.latest = latest
    comfy = types.ModuleType("comfy")
    comfy.model_base = base_mod
    comfy.model_management = mm
    for name, module in (("torch", torch_mod), ("comfy", comfy), ("comfy.model_base", base_mod),
                         ("comfy.model_management", mm), ("comfy_api", api),
                         ("comfy_api.latest", latest), ("comfy_api.latest.io", io)):
        sys.modules[name] = module
    spec = importlib.util.spec_from_file_location("h3_barrier", NODE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module, mm, torch_mod


class GuardTests(unittest.TestCase):
    def setUp(self):
        self.mod, self.mm, self.torch = load_module()
        self.mm.current_loaded_models = []
        self.mm.fail = None
        self.torch.cuda.available = True
        self.torch.cuda.allocated = 0.0

    def test_classifies_loaded_models(self):
        class CLIP:
            pass
        class VAE:
            pass
        self.mm.current_loaded_models = [Loaded(FakeBaseModel()), Loaded(CLIP()), Loaded(VAE()), Loaded(None)]
        kinds = self.mod.resident_kinds()
        self.assertEqual(kinds, {"diffusion": 1, "text_encoder": 1, "vae": 1, "other": 1})

    def test_guard_refuses_a_surviving_diffusion_model(self):
        class Stubborn:
            current_loaded_models = [Loaded(FakeBaseModel())]

            @staticmethod
            def unload_all_models():
                return None

        self.mod.comfy.model_management = Stubborn()
        with self.assertRaises(RuntimeError):
            self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, "nonce-123456")

    def test_guard_passes_dimensions_through_unchanged(self):
        out = self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, "nonce-123456")
        self.assertEqual(tuple(out), (640, 352, 1280, 704, 124))

    def test_guard_requires_a_nonce(self):
        for nonce in ("", "short", None):
            with self.assertRaises(ValueError):
                self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, nonce)

    def test_guard_refuses_an_unreadable_allocation(self):
        self.torch.cuda.available = False
        with self.assertRaises(RuntimeError) as ctx:
            self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, "nonce-123456")
        self.assertIn("could not be measured", str(ctx.exception))
        self.torch.cuda.available = True

    def test_guard_refuses_a_large_residual_allocation(self):
        self.torch.cuda.allocated = 6000 * 2 ** 20
        with self.assertRaises(RuntimeError) as ctx:
            self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, "nonce-123456")
        self.assertIn("cap", str(ctx.exception))

    def test_release_refuses_an_unreadable_allocation(self):
        self.torch.cuda.available = False
        try:
            with self.assertRaises(RuntimeError) as ctx:
                self.mod.RiverFieldConditioningRelease.execute(
                    object(), object(), object(), "nonce-123456")
            self.assertIn("could not be measured", str(ctx.exception))
        finally:
            self.torch.cuda.available = True

    def test_stale_diffusion_model_is_unloaded_first(self):
        self.mm.current_loaded_models = [Loaded(FakeBaseModel())]
        self.mod.RiverFieldConditioningGuard.execute(640, 352, 1280, 704, 124, "nonce-123456")
        self.assertEqual(self.mm.unloads, 1)
        self.assertEqual(self.mod.resident_kinds()["diffusion"], 0)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.mod, self.mm, self.torch = load_module()
        self.mm.current_loaded_models = []
        self.mm.fail = None
        self.torch.cuda.available = True
        self.torch.cuda.allocated = 1024.0
        self.cond_low = object()
        self.cond_high = object()
        self.latent = object()

    def run_release(self, cap=3072.0):
        return self.mod.RiverFieldConditioningRelease.execute(
            self.cond_low, self.cond_high, self.latent, "nonce-123456", cap)

    def test_release_returns_the_same_objects(self):
        out = self.run_release()
        self.assertIs(out[0], self.cond_low)
        self.assertIs(out[1], self.cond_high)
        self.assertIs(out[2], self.latent)

    def test_release_refuses_above_the_memory_cap(self):
        self.torch.cuda.allocated = 4096 * 2 ** 20
        with self.assertRaises(RuntimeError) as ctx:
            self.run_release(3072.0)
        self.assertIn("cap", str(ctx.exception))

    def test_release_refuses_a_resident_text_encoder(self):
        class CLIP:
            pass
        self.mm.unload_all_models = lambda: None
        self.mm.current_loaded_models = [Loaded(CLIP())]
        with self.assertRaises(RuntimeError) as ctx:
            self.run_release()
        self.assertIn("text encoder", str(ctx.exception))

    def test_release_requires_a_nonce(self):
        with self.assertRaises(ValueError):
            self.mod.RiverFieldConditioningRelease.execute(
                self.cond_low, self.cond_high, self.latent, "")

    def test_failure_propagates_and_is_not_swallowed(self):
        self.mm.fail = "allocator exploded"
        with self.assertRaises(RuntimeError) as ctx:
            self.run_release()
        self.assertIn("allocator exploded", str(ctx.exception))

    def test_release_empties_the_cache(self):
        self.run_release()
        self.assertIn("empty_cache", self.torch.cuda.calls)

    def test_report_marks_missing_release(self):
        class VAE:
            pass
        self.mm.unload_all_models = lambda: None
        self.mm.current_loaded_models = [Loaded(VAE())]
        report = self.mod.release_report(3072.0)
        self.assertFalse(report["ok"])
        self.assertTrue(any("VAE" in problem for problem in report["problems"]))


class NonceTests(unittest.TestCase):
    def test_nonce_changes_between_calls(self):
        mod, _mm, _torch = load_module()
        first = mod.RiverFieldRunNonce.execute()[0]
        second = mod.RiverFieldRunNonce.execute()[0]
        self.assertNotEqual(first, second)
        self.assertTrue(first.startswith("rf-"))


if __name__ == "__main__":
    unittest.main()
