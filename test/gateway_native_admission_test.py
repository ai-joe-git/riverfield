"""Native RiverFlash admission policy regression tests.

The independent native HIP engine is admitted against the server-computed configuration-derived
estimate (its own measured 22.24 GiB engine class + 8 GiB reserve), with UMA single-count RAM
accounting on AMD Strix Halo — while the legacy ComfyUI H3 floors, the external model-server
protection and the operational gates stay untouched. The estimate and its components are exposed
in the gateway's diagnostic log and in the refusal body.

    /home/zardoz/comfyui-vanilla-gfx1151/.venv-r101/bin/python test/gateway_native_admission_test.py
"""
import importlib.util
import json
import os
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.parse import urlencode

os.environ["RIVERFIELD_TOKEN"] = "t0k"

spec = importlib.util.spec_from_file_location("riverfield_gateway", Path(__file__).parents[1] / "infra/gateway.py")
gateway = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gateway)

from aiohttp import ClientSession, web  # noqa: E402  (after the token env is set)


def _fixed_readback(result):
    async def readback(_pantry):
        return result
    return readback


# The server-computed estimate of the verified native configuration (864x480, 362 frames,
# DWD 2 steps, no references, no upscale): 8 GiB reserve + max(22774 measured, 22783 denoise).
ESTIMATE = {
    "required_mb": 30975,
    "components": {
        "host_reserve_mb": 8192, "measured_peak_mb": 22774,
        "activation_mb_per_mpixel_frame": 4.5, "conditioning_adder_mb": 512,
        "config": {"width": 864, "height": 480, "frames": 362, "steps": 2, "mode": "t2va", "upscale": "off"},
        "stages": {"denoise": {"model_mb": 22107, "activation_mb": 676, "peak_mb": 22783}},
        "peak_stage": "denoise",
    },
}


def native_query(**changes):
    query = {"app": "h3-fl2va-riverflash", "native": "1",
             "native_required_mb": str(ESTIMATE["required_mb"]),
             "native_components": json.dumps(ESTIMATE["components"])}
    query.update({key: (None if value is None else str(value)) for key, value in changes.items()})
    return {key: value for key, value in query.items() if value is not None}


class NativeAdmissionTests(unittest.IsolatedAsyncioTestCase):
    """HTTP-level tests against the real gateway app with patched host measurements."""

    async def _admit(self, query, *, ram=100802, gtt=34200, rss=0,
                     vram_free_bytes=124 * 1024 ** 2, worker_state=None):
        memory = {"ram_available_mb": ram, "gtt_used_mb": gtt, "model_server_rss_mb": rss}
        stats = {"devices": [{"vram_free": vram_free_bytes}]} if worker_state is None else {}
        readback = ({"state": worker_state}, stats) if worker_state else ({}, stats)
        log = MagicMock()
        runner = web.AppRunner(gateway.make_app())
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        port = site._server.sockets[0].getsockname()[1]
        try:
            with patch.object(gateway, "host_memory", lambda: memory), \
                 patch.object(gateway, "worker_readback", _fixed_readback(readback)), \
                 patch.object(gateway, "DIAGNOSTIC_LEASE", Path("/nonexistent-lease.json")), \
                 patch.object(gateway, "log", log):
                async with ClientSession() as session:
                    async with session.get(f"http://127.0.0.1:{port}/riverfield/admission?{urlencode(query)}",
                                           headers={"Authorization": "Bearer t0k"}) as response:
                        return response.status, await response.json(), log
        finally:
            await runner.cleanup()

    async def test_uma_native_admission_counts_the_unified_pool_once(self):
        # Strix Halo regression: the dedicated VRAM pool is 512 MiB (vram_free ~124 MiB) while
        # the device draws from host RAM. A native job with 40000 MiB available — above its
        # 30975 MiB estimate — must be admitted: the tiny dedicated pool must never
        # double-count the same physical memory and block every native render forever.
        status, body, log = await self._admit(native_query(), ram=40000)
        self.assertEqual(status, 200, body)
        self.assertTrue(body.get("admitted"))
        logged = " ".join(str(call) for call in log.info.call_args_list)
        self.assertIn("native admission granted", logged)
        self.assertIn("required=30975", logged)
        self.assertIn("components:", logged)

    async def test_uma_native_refusal_exposes_the_estimate_and_components(self):
        status, body, log = await self._admit(native_query(), ram=20000)
        self.assertEqual(status, 409, body)
        self.assertEqual(body.get("code"), "MEMORY_PRESSURE")
        self.assertEqual(body.get("native_required_mb"), 30975)
        self.assertEqual(body.get("native_components", {}).get("peak_stage"), "denoise")
        self.assertIn("components:", body.get("error", ""))
        logged = " ".join(str(call) for call in log.warning.call_args_list)
        self.assertIn("native admission refused", logged)

    async def test_legacy_comfyui_policy_is_unchanged(self):
        # No native parameters: the legacy ComfyUI H3 floor still governs the non-native apps —
        # the exact scenario that blocked job 20261220-135533457-0182 stays blocked for legacy.
        status, body, _ = await self._admit({"app": "h3-fl2va-riverflash"},
                                            ram=100802, vram_free_bytes=30000 * 1024 ** 2)
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "MEMORY_PRESSURE")
        self.assertEqual(body.get("required_ram_mb"), gateway.H3_UMA_FLOOR_MB)
        self.assertEqual(body.get("required_ram_mb"), 101417)
        # And it still admits when both legacy gates pass.
        status, body, _ = await self._admit({"app": "h3-fl2va-riverflash"},
                                            ram=102000, vram_free_bytes=30000 * 1024 ** 2)
        self.assertEqual(status, 200, body)

    async def test_external_model_server_protection_is_preserved_for_native(self):
        status, body, _ = await self._admit(native_query(), ram=100000, rss=3000)
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "MEMORY_PRESSURE")
        # The protection keeps its legacy scope: a non-H3 native app is not gated by model RSS.
        status, body, _ = await self._admit(native_query(app="relayvsr-upscale"), ram=100000, rss=3000)
        self.assertEqual(status, 200, body)

    async def test_discrete_gpu_native_admission_uses_the_device_gate(self):
        # No GTT accounting (discrete GPU): the engine's allocations gate on device memory
        # (max of the basic floor and the estimate minus its reserve); host RAM keeps its floor.
        status, body, _ = await self._admit(native_query(), gtt=None, ram=40000,
                                            vram_free_bytes=20000 * 1024 ** 2)
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "MEMORY_PRESSURE")
        status, body, _ = await self._admit(native_query(), gtt=None, ram=40000,
                                            vram_free_bytes=30000 * 1024 ** 2)
        self.assertEqual(status, 200, body)
        status, body, _ = await self._admit(native_query(), gtt=None, ram=10000,
                                            vram_free_bytes=40000 * 1024 ** 2)
        self.assertEqual(status, 409, "host RAM keeps the basic floor on discrete-GPU hosts")

    async def test_crashed_worker_still_blocks_native_admission(self):
        status, body, _ = await self._admit(native_query(), ram=100000, worker_state="crashed")
        self.assertEqual(status, 409)
        self.assertEqual(body.get("code"), "WORKER_CRASHED")

    async def test_malformed_native_parameters_are_rejected_not_downgraded(self):
        status, body, _ = await self._admit({"app": "h3-fl2va-riverflash", "native": "1",
                                             "native_required_mb": "abc", "native_components": "{}"},
                                            ram=100000)
        self.assertEqual(status, 400)
        self.assertEqual(body.get("code"), "RENDER_ADMISSION_UNAVAILABLE")


if __name__ == "__main__":
    unittest.main(verbosity=2)
