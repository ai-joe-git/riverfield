#!/usr/bin/env python3
"""W4A8 projection benchmark on one real Qwen MLP gate projection. PLAN ONLY.

Real operands, real layout: `model.language_model.layers.0.mlp.gate_proj` from
qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors (N=17408, K=5120,
packed int4 qdata, fp8 group scales, fp32 channel scales, fp16 codebook, convrot
256). Nothing else from the checkpoint is loaded.

Paths compared, with the caveat that they do not have identical semantics:

  A  comfy_kitchen.w4a8_int8_linear      fused HIP: rotate+quantise the activation,
                                         decode int4 by column chunk, WMMA INT8
  B  the same call under registry.use_backend("eager")   the backend the registry
                                         falls back to when a constraint fails
  C  dequantise the weight to fp16 once, then F.linear   cached conversion
  C' the same, converting the weight per call            per-call conversion

What is measured per path and per M: latency (median/min/max of bounded reps),
achieved TFLOP/s, peak allocated and reserved memory, workspace width, and a
numerical comparison against C before any timing is trusted.

Safety: the benchmark runs in its own process, takes the shared diagnostic lease so
the app cannot submit or unload under it, samples RAM and GTT every second, aborts on
sustained pressure or a hard timeout, and stops every remaining case on a fatal HIP
error. Unsupported operators skip only their own path.

    python3 local/bench-te-w4a8.py                 # plan
    python3 local/bench-te-w4a8.py --check-cpu     # load the one tensor set, CPU only
    python3 local/bench-te-w4a8.py --execute       # GPU, not authorised

No profiler is used. If a kernel trace is ever needed, scope it to a single GEMM
invocation; do not trace the model, and do not call profiler.stop() from a thread.
"""
from __future__ import annotations

import argparse
import json
import os
import signal
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CKPT = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI/models/text_encoders/"
            "qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors")
PREFIX = "model.language_model.layers.0.mlp.gate_proj"
N, K = 17408, 5120
GROUP_SIZE, CONVROT = 16, 256
MS = [1, 128, 512, 1643]
PATHS = ["A_fused", "B_eager", "C_dense_cached", "C_dense_percall"]
REPS = 5
BLOCKS = 2
COMFY = "http://127.0.0.1:8189"
LEASE = Path("/tmp/opencode/riverfield/diagnostics/lease.json")
GTT_GLOB = "/sys/class/drm/card*/device/mem_info_gtt_used"

GUARD = {"ramFreeMinMB": 32_000, "gttMaxMB": 70_000, "sustainedSamples": 3}
COSINE_MIN = 0.99


# ---------------------------------------------------------------- pure helpers

def flops(n: int, k: int, m: int) -> float:
    return 2.0 * n * k * m


def plan() -> dict:
    rows = []
    for m in MS:
        f = flops(N, K, m)
        rows.append({"M": m, "tflops": round(f / 1e12, 4),
                     "gemv": m <= 8,
                     "measuredEncodeShare": round(m / 1643, 3)})
    return {"tensor": PREFIX, "N": N, "K": K, "groupSize": GROUP_SIZE,
            "convrotGroupsize": CONVROT, "cases": rows, "paths": PATHS,
            "reps": REPS, "blocks": BLOCKS,
            "note": "one encode at S=1643 calls this projection 64 times"}


def abba_schedule(paths: list[str], blocks: int) -> list[str]:
    """Palindrome per block: A B C C B A. Every path sees early and late slots."""
    order: list[str] = []
    for _ in range(blocks):
        order.extend(paths)
        order.extend(reversed(paths))
    return order


def classify_error(exc: BaseException) -> str:
    """'fatal' stops every remaining case; 'unsupported' skips one path."""
    text = f"{type(exc).__name__}: {exc}".lower()
    if isinstance(exc, (MemoryError, SystemExit, KeyboardInterrupt)):
        return "fatal"
    if "acceleratorerror" in text:
        return "fatal"
    for marker in ("hiperror", "hip error", "launch failure", "device lost",
                   "out of memory", "hsa_status", "gpu reset", "mes "):
        if marker in text:
            return "fatal"
    for marker in ("not implemented", "notimplemented", "unsupported",
                   "not supported", "no capable backend", "backendsnotimplemented",
                   "invalid argument"):
        if marker in text:
            return "unsupported"
    return "fatal"       # unknown is not safe to continue past


def checkpoint_expectations() -> dict:
    return {
        ".weight": ("I8", [N, K // 2]),
        ".weight_s_rel": ("F8_E4M3", [N, K // GROUP_SIZE]),
        ".weight_s_channel": ("F32", [N]),
        ".weight_codebook": ("F32", [16]),
        ".comfy_quant": ("U8", [72]),
    }


def read_header(path: Path) -> dict:
    import struct

    with path.open("rb") as f:
        length = struct.unpack("<Q", f.read(8))[0]
        return json.loads(f.read(length))


def verify_metadata(path: Path) -> list[str]:
    problems = []
    if not path.is_file():
        return [f"checkpoint missing: {path}"]
    header = read_header(path)
    for suffix, (dtype, shape) in checkpoint_expectations().items():
        key = PREFIX + suffix
        entry = header.get(key)
        if entry is None:
            problems.append(f"missing tensor {key}")
            continue
        if entry.get("dtype") != dtype:
            problems.append(f"{key}: dtype {entry.get('dtype')} != {dtype}")
        if list(entry.get("shape") or []) != shape:
            problems.append(f"{key}: shape {entry.get('shape')} != {shape}")
    return problems


# ---------------------------------------------------------------- environment

def queue_state() -> tuple[int, int]:
    with urllib.request.urlopen(f"{COMFY}/queue", timeout=5) as r:
        q = json.loads(r.read())
    return len(q.get("queue_running") or []), len(q.get("queue_pending") or [])


def ram_free_mb() -> int | None:
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) // 1024
    except OSError:
        return None
    return None


def gtt_mb() -> int | None:
    total, seen = 0, False
    for field in Path("/sys/class/drm").glob("card*/device/mem_info_gtt_used"):
        try:
            total += int(field.read_text().split()[0]) // 1024 // 1024
            seen = True
        except (OSError, ValueError):
            continue
    return total if seen else None


def lease_owner_alive(body: dict) -> bool:
    pid = body.get("owner_pid")
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


class Lease:
    """The same reservation the diagnostics use; the gateway honours this file."""

    def __init__(self, label: str):
        self.label = label
        self.owner = str(uuid.uuid4())
        self.path = LEASE

    def held_by_other(self) -> dict | None:
        try:
            body = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(body, dict):
            return None
        if body.get("owner_pid") == os.getpid():
            return None
        if body.get("prompt_id") or lease_owner_alive(body):
            return body
        return None

    def take(self) -> None:
        other = self.held_by_other()
        if other is not None:
            raise SystemExit(f"a diagnostic lease is held by pid {other.get('owner_pid')} "
                             f"({other.get('label')}); refusing to compete")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        body = {"owner": self.owner, "owner_pid": os.getpid(), "label": self.label,
                "started_at": time.time(), "expires_at": time.time() + 1800,
                "prompt_id": None, "evidence": "local/bench-te-w4a8.py"}
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=1) + "\n")
        os.replace(tmp, self.path)

    def release(self) -> None:
        try:
            body = json.loads(self.path.read_text())
            if body.get("owner") == self.owner:
                self.path.unlink(missing_ok=True)
        except (OSError, ValueError):
            pass


class Watch:
    """Sustained-pressure detector; a single spike never aborts."""

    def __init__(self, interval: float = 1.0):
        self.interval = interval
        self.samples: list[dict] = []
        self.breach = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="te-bench-watch", daemon=True)

    def _run(self) -> None:
        streak = 0
        while not self._stop.wait(self.interval):
            ram, gtt = ram_free_mb(), gtt_mb()
            self.samples.append({"t": round(time.time(), 3), "ramFreeMB": ram, "gttMB": gtt})
            if ram is None or gtt is None:
                streak += 1
            elif ram < GUARD["ramFreeMinMB"] or gtt > GUARD["gttMaxMB"]:
                streak += 1
            else:
                streak = 0
            if streak >= GUARD["sustainedSamples"]:
                self.breach = True
                return

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()


# ---------------------------------------------------------------- GPU work

def load_operands(torch, safe_open, device):
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        qdata = f.get_tensor(PREFIX + ".weight").to(device)
        s_rel = f.get_tensor(PREFIX + ".weight_s_rel").to(device)
        s_channel = f.get_tensor(PREFIX + ".weight_s_channel").to(device)
        codebook = f.get_tensor(PREFIX + ".weight_codebook").to(device)
    return qdata, s_rel, s_channel, codebook


def build_paths(torch, ck, operands, dtype):
    qdata, s_rel, s_channel, codebook = operands
    kw = dict(qdata=qdata, s_rel=s_rel, s_channel=s_channel, codebook=codebook,
              bias=None, group_size=GROUP_SIZE, convrot_groupsize=CONVROT, out_dtype=dtype)

    dense_weight = {"cached": None}
    conv_seconds = {"dense": None}

    def fused(x):
        return ck.w4a8_int8_linear(x, **kw)

    def eager(x):
        with ck.registry.use_backend("eager"):
            return ck.w4a8_int8_linear(x, **kw)

    def dense_cached(x):
        return torch.nn.functional.linear(x, dense_weight["cached"])

    def dense_percall(x):
        w = ck.dequantize_w4a8_int8_weight(
            qdata, s_rel, s_channel, codebook=codebook, group_size=GROUP_SIZE,
            convrot_groupsize=CONVROT, output_dtype=dtype)
        return torch.nn.functional.linear(x, w)

    def convert_once():
        t0 = time.perf_counter()
        w = ck.dequantize_w4a8_int8_weight(
            qdata, s_rel, s_channel, codebook=codebook, group_size=GROUP_SIZE,
            convrot_groupsize=CONVROT, output_dtype=dtype)
        torch.cuda.synchronize()
        conv_seconds["dense"] = time.perf_counter() - t0
        dense_weight["cached"] = w

    return ({"A_fused": fused, "B_eager": eager,
             "C_dense_cached": dense_cached, "C_dense_percall": dense_percall},
            convert_once, conv_seconds, kw)


def cosine(a, b) -> float:
    a = a.float().reshape(-1)
    b = b.float().reshape(-1)
    denom = (a.norm() * b.norm()).item()
    return 1.0 if denom == 0 else (a @ b).item() / denom


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--check-cpu", action="store_true")
    parser.add_argument("--reps", type=int, default=REPS)
    parser.add_argument("--blocks", type=int, default=BLOCKS)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--out", default="out/bench/te-w4a8-fused.json")
    args = parser.parse_args()

    p = plan()
    print(f"{p['tensor']}  N={N} K={K}  group={GROUP_SIZE} convrot={CONVROT}")
    for row in p["cases"]:
        print(f"  M={row['M']:<5} {row['tflops']:>8.3f} TFLOPs  "
              f"{'GEMV' if row['gemv'] else 'chunked GEMM'}  "
              f"{row['measuredEncodeShare'] * 100:5.1f}% of one encode's gate work")
    print(f"  schedule per block: {' '.join(abba_schedule(PATHS, 1))}")

    problems = verify_metadata(CKPT)
    for problem in problems:
        print(f"  ! {problem}")

    if args.check_cpu:
        return check_cpu()

    if not args.execute:
        print("\nplan only. --execute is not authorised.")
        return 0 if not problems else 1

    if problems:
        print("refusing to benchmark: the checkpoint shape/dtype assumptions do not hold")
        return 1

    if "CUDA_VISIBLE_DEVICES" in os.environ and not os.environ["CUDA_VISIBLE_DEVICES"]:
        print("refusing to execute with the GPU hidden")
        return 1

    import torch
    import comfy_kitchen as ck
    from safetensors import safe_open

    running, pending = queue_state()
    if running or pending:
        print("refusing: the ComfyUI queue is not empty")
        return 1
    if (ram_free_mb() or 0) < GUARD["ramFreeMinMB"]:
        print(f"refusing: only {ram_free_mb()} MB of RAM free")
        return 1

    lease = Lease("W4A8 gate_proj benchmark")
    lease.take()
    watch = Watch()
    watch.start()

    def on_timeout(_sig, _frame):
        raise TimeoutError(f"benchmark exceeded {args.timeout}s")

    def on_term(_sig, _frame):
        raise SystemExit("terminated")

    signal.signal(signal.SIGALRM, on_timeout)
    signal.signal(signal.SIGTERM, on_term)
    signal.alarm(args.timeout)

    device = torch.device("cuda")
    dtype = torch.float16
    results = {"plan": p, "device": None, "dtype": str(dtype), "dispatch": {}, "cases": []}
    exit_code = 0
    try:
        results["device"] = torch.cuda.get_device_name(0)
        results["dispatch"]["backends"] = ck.list_backends()
        results["dispatch"]["priority"] = list(ck.registry.get_priority()) \
            if hasattr(ck.registry, "get_priority") else None
        try:
            from comfy_kitchen.backends.hip import _w4a8_chunk_cols
        except Exception:  # noqa: BLE001
            _w4a8_chunk_cols = None

        operands = load_operands(torch, safe_open, device)
        paths, convert_once, conv_seconds, kw = build_paths(torch, ck, operands, dtype)

        for m in MS:
            if watch.breach:
                results["cases"].append({"M": m, "abort": "resource pressure"})
                exit_code = 3
                break
            x = torch.randn(m, K, dtype=dtype, device=device)
            torch.cuda.synchronize()
            torch.cuda.reset_peak_memory_stats()

            # which backend the registry actually selects for this call, shape included
            try:
                selected = ck.registry.get_capable_backend("w4a8_int8_linear", {**kw, "x": x})
            except Exception as exc:  # noqa: BLE001
                selected = f"{type(exc).__name__}: {exc}"

            # equivalence before timing: A against the fp16 dense reference
            try:
                convert_once()
                ref = paths["C_dense_cached"](x)
                got = paths["A_fused"](x)
                torch.cuda.synchronize()
                cos = cosine(got, ref)
                finite = bool(torch.isfinite(got).all()) and bool(torch.isfinite(ref).all())
            except BaseException as exc:  # noqa: BLE001
                kind = classify_error(exc)
                results["cases"].append({"M": m, "equivalence": {"error": f"{type(exc).__name__}: {exc}", "kind": kind}})
                if kind == "fatal":
                    exit_code = 2
                    break
                continue

            case = {"M": m, "selectedBackend": selected, "equivalence": {"cosineA_vs_dense": round(cos, 6), "finite": finite,
                                            "denseConversionMs": round((conv_seconds["dense"] or 0) * 1000, 2)}}
            if not finite or cos < COSINE_MIN:
                case["timing"] = "skipped: numerical equivalence failed"
                results["cases"].append(case)
                continue

            peak_alloc = torch.cuda.max_memory_allocated() / 2 ** 20
            peak_reserved = torch.cuda.max_memory_reserved() / 2 ** 20
            case["workspace"] = None
            if _w4a8_chunk_cols is not None:
                try:
                    case["workspace"] = {"chunkCols": int(_w4a8_chunk_cols(m, N, K, device)),
                                         "bytes": int(_w4a8_chunk_cols(m, N, K, device)) * K}
                except Exception:  # noqa: BLE001
                    case["workspace"] = "unavailable"
            case["ramFreeMB"] = ram_free_mb()
            case["gttMB"] = gtt_mb()

            timings: dict[str, list[float]] = {name: [] for name in PATHS}
            failures: dict[str, str] = {}
            for name in abba_schedule(PATHS, args.blocks):
                if name in failures:
                    continue
                if watch.breach:
                    case["abort"] = "resource pressure"
                    exit_code = 3
                    break
                fn = paths[name]
                try:
                    fn(x)                                    # warm each path once
                    torch.cuda.synchronize()
                    t0 = time.perf_counter()
                    fn(x)
                    torch.cuda.synchronize()
                    timings[name].append((time.perf_counter() - t0) * 1000)
                except BaseException as exc:  # noqa: BLE001
                    kind = classify_error(exc)
                    failures[name] = f"{kind}: {type(exc).__name__}: {exc}"
                    if kind == "fatal":
                        case["fatal"] = failures[name]
                        exit_code = 2
                        break
            if exit_code == 2:
                case["paths"] = {k: {"error": v} for k, v in failures.items()}
                results["cases"].append(case)
                break

            case["paths"] = {}
            for name in PATHS:
                values = timings.get(name) or []
                if not values:
                    case["paths"][name] = {"error": failures.get(name, "not measured")}
                    continue
                med = sorted(values)[len(values) // 2]
                case["paths"][name] = {
                    "ms": round(med, 4), "min": round(min(values), 4), "max": round(max(values), 4),
                    "tops": round((flops(N, K, m) / 1e12) / (med / 1000), 3), "n": len(values),
                }
            case["peakAllocMB"] = round(peak_alloc, 1)
            case["peakReservedMB"] = round(peak_reserved, 1)
            results["cases"].append(case)
            print(json.dumps(case))
            Path(args.out).parent.mkdir(parents=True, exist_ok=True)
            Path(args.out).write_text(json.dumps(results, indent=1) + "\n")
    except TimeoutError as exc:
        results["abort"] = str(exc)
        exit_code = 4
    except BaseException as exc:  # noqa: BLE001
        results["abort"] = f"{type(exc).__name__}: {exc}"
        exit_code = 2 if classify_error(exc) == "fatal" else 5
    finally:
        signal.alarm(0)
        watch.stop()
        lease.release()
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(results, indent=1) + "\n")
    return exit_code


def check_cpu() -> int:
    """Load the five tensors on the host and validate the operand contract. No GPU."""
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HIP_VISIBLE_DEVICES"] = ""
    try:
        import torch
        from safetensors import safe_open
    except Exception as exc:  # noqa: BLE001
        print(f"  ! torch/safetensors unavailable: {exc}")
        return 1
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        tensors = {s: f.get_tensor(PREFIX + s) for s in
                   (".weight", ".weight_s_rel", ".weight_s_channel", ".weight_codebook")}
        meta = json.loads(bytes(f.get_tensor(PREFIX + ".comfy_quant").tolist()).decode())
    ok = True
    for name, t in tensors.items():
        print(f"  {name:<20} {str(t.dtype):<18} {tuple(t.shape)}  {t.numel() * t.element_size() / 1e6:.2f} MB")
    print(f"  comfy_quant          {meta}")
    if meta.get("format") != "asym_w4a8_int8" or meta.get("group_size") != GROUP_SIZE \
            or meta.get("convrot_groupsize") != CONVROT:
        print("  ! comfy_quant does not match the benchmark's assumptions")
        ok = False
    try:
        from comfy_kitchen.tensor.w4a8_int8 import AsymW4A8Int8Layout
        params = AsymW4A8Int8Layout.Params(
            scale=tensors[".weight_s_rel"], orig_dtype=torch.float16, orig_shape=(N, K),
            s_channel=tensors[".weight_s_channel"], codebook=tensors[".weight_codebook"],
            group_size=GROUP_SIZE, convrot_groupsize=CONVROT)
        print(f"  layout params        group={params.group_size} convrot={params.convrot_groupsize} "
              f"orig={params.orig_shape}")
    except Exception as exc:  # noqa: BLE001
        print(f"  ! could not build the layout params: {type(exc).__name__}: {exc}")
        ok = False
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
