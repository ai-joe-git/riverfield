# RiverFlash lab-only instrumentation. Not part of the stable install.
import os
from pathlib import Path
import torch

_ARMED = False

class RiverFlashProfilerArm:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model": ("MODEL",)}}
    RETURN_TYPES = ("MODEL",)
    RETURN_NAMES = ("model",)
    FUNCTION = "arm"
    CATEGORY = "RiverFlash/Lab"

    def arm(self, model):
        global _ARMED
        if os.environ.get("RIVERFLASH_PROFILE") == "1" and not _ARMED:
            import comfy.samplers
            out = Path(os.environ.get("RIVERFLASH_PROFILE_DIR", "/home/zardoz/riverflash-h3-lab/results/profile"))
            out.mkdir(parents=True, exist_ok=True)
            original = comfy.samplers.CFGGuider.sample
            if not getattr(original, "_riverflash_profiled", False):
                def wrapped(self, *args, **kwargs):
                    activities = [torch.profiler.ProfilerActivity.CPU, torch.profiler.ProfilerActivity.CUDA]
                    with torch.profiler.profile(activities=activities, record_shapes=False,
                                                profile_memory=False, with_stack=False) as prof:
                        result = original(self, *args, **kwargs)
                    trace = out / f"sample-{os.getpid()}-{int(torch.cuda.current_time() if hasattr(torch.cuda,'current_time') else 0)}.json"
                    prof.export_chrome_trace(str(trace))
                    return result
                wrapped._riverflash_profiled = True
                comfy.samplers.CFGGuider.sample = wrapped
            _ARMED = True
        return (model,)

NODE_CLASS_MAPPINGS = {"RiverFlashProfilerArm": RiverFlashProfilerArm}
NODE_DISPLAY_NAME_MAPPINGS = {"RiverFlashProfilerArm": "RiverFlash Profiler Arm (lab)"}

# Lab-only kernel swap for the H3 INT8 projections (see h3gemm_shim.py).
if os.environ.get("RIVERFLASH_H3GEMM") == "1" or os.environ.get("RIVERFLASH_H3GEMM_LOG") == "1":
    import importlib.util

    _spec = importlib.util.spec_from_file_location(
        "riverflash_h3gemm_shim", Path(__file__).with_name("h3gemm_shim.py")
    )
    _mod = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_mod)
