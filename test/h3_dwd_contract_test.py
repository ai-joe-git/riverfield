"""Exercise DWD's integration with the native segment archive without a GPU."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import unittest
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "riverfield_h3_dwd", ROOT / "comfy-nodes/riverfield-comfy-nodes/nodes/h3_dwd.py"
)
dwd = importlib.util.module_from_spec(SPEC)
stub_io = SimpleNamespace(ComfyNode=object, Custom=lambda name: name)
with patch.dict(sys.modules, {"comfy_api.latest": SimpleNamespace(io=stub_io)}):
    SPEC.loader.exec_module(dwd)


class DWDContract(unittest.TestCase):
    def test_native_pipeline_only_swaps_video_archives_for_single_stage(self):
        def native_execute(*args):
            return SimpleNamespace(expand={
                "partA": {"class_type": dwd.NATIVE_ARCHIVE, "inputs": {"x": 1}},
                "partB": {"class_type": dwd.NATIVE_ARCHIVE, "inputs": {"x": 2}},
                "merged": {"class_type": "MiniMaxH3SegmentVideoOutput"},
            })

        with patch.object(dwd, "node", return_value=SimpleNamespace(execute=native_execute)):
            for second_pass in (False, True):
                plan = {"segment_count": 2, "second_pass": second_pass}
                result = dwd.RiverFieldH3DWDVideoSampler.execute(
                    "model", "clip", "video_vae", "audio_vae", plan, "euler", "sigmas", 1, True
                )
                expected = dwd.NATIVE_ARCHIVE if second_pass else dwd.DWD_ARCHIVE
                self.assertEqual(result.expand["partA"], {"class_type": expected, "inputs": {"x": 1}})
                self.assertEqual(result.expand["partB"]["class_type"], expected)
                self.assertEqual(result.expand["merged"]["class_type"], "MiniMaxH3SegmentVideoOutput")

    def test_archive_keeps_audio_and_decodes_the_matching_joint_latent(self):
        def archive(plan, state, latent, video_decoder, audio_vae, iteration):
            self.assertEqual(audio_vae, "audio VAE")
            self.assertEqual(iteration, 3)
            self.assertEqual(latent, "joint latent")
            return video_decoder.decode("video only"), state

        def decode(latent):
            self.assertEqual(latent, "joint latent")
            return ("DWD pixels",)

        nodes = {
            dwd.NATIVE_ARCHIVE: SimpleNamespace(execute=archive),
            "DWD Decode": lambda: SimpleNamespace(decode=decode),
        }
        with patch.object(dwd, "node", side_effect=nodes.__getitem__):
            result = dwd.RiverFieldH3DWDSegmentArchive.execute(
                {}, "archive state", "joint latent", object(), "audio VAE", 3
            )
        self.assertEqual(result, ("DWD pixels", "archive state"))


if __name__ == "__main__":
    unittest.main()
