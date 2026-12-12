#!/usr/bin/env python3
"""W4A8 projection benchmark on one real Qwen MLP gate projection.

Real operands, real layout: `model.language_model.layers.0.mlp.gate_proj` from
qwen3.8_27b_uncensored_heretic_w4a8_convrot_v2.safetensors (N=17408, K=5120, packed
int4, fp8 group scales, fp32 channel scales, fp16 codebook, convrot 256). Nothing
else from the checkpoint is loaded.

Stage 1 measures the native fused HIP path at M = 1, 128, 512, 1643. Only if all four
cases complete, stay finite, and the ConvRot contract check passes does stage 2
measure the comparison paths at M = 1643:

  A_fused          comfy_kitchen.w4a8_int8_linear, the path the model uses
  B_eager          the same call under registry.use_backend("eager")
  C_dense_cached   dequantise the weight to fp16 once, then F.linear
  C_dense_percall  the same conversion repeated per call

Semantics differ (A quantises activations to int8 with ConvRot, C does not), so all
paths are compared numerically and the result is reported, not asserted equal.

Safety: separate process, the shared diagnostic lease taken before any GPU tensor and
released only after the GPU allocations are freed, queue/health rechecks before each
case, a 1 s RAM/GTT sampler, a hard SIGALRM, and an external watchdog
(local/bench-te-w4a8-watchdog.py) because SIGALRM cannot interrupt a blocked native
HIP call.

    python3 local/bench-te-w4a8.py --plan
    python3 local/bench-te-w4a8.py --check-cpu
    python3 local/bench-te-w4a8-watchdog.py --timeout 900 --stall 30
"""
from __future__ import annotations

import argparse
import gc
import json
import os
import signal
import statistics
import struct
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
COMPARISON_M = 1643
PATHS = ["A_fused", "B_eager", "C_dense_cached", "C_dense_percall"]
REPS = 5
SEED = 20261212
COMFY = "http://127.0.0.1:8189"
LEASE = Path("/tmp/opencode/riverfield/diagnostics/lease.json")
HEARTBEAT = ROOT / "out/bench/te-w4a8.heartbeat"

GUARD = {"ramFreeMinMB": 32_000, "gttMaxMB": 70_000, "sustainedSamples": 3}
COSINE_MIN = 0.99
COSINE_SAME_OP = 0.9999     # A vs B: same operator, different backend

EXIT_OK, EXIT_FATAL, EXIT_PRESSURE, EXIT_TIMEOUT, EXIT_UNSUPPORTED, EXIT_INVALID = 0, 2, 3, 4, 5, 6


# ---------------------------------------------------------------- pure helpers

def flops(n: int, k: int, m: int) -> float:
    return 2.0 * n * k * m


def plan() -> dict:
    rows = [{"M": m, "tflops": round(flops(N, K, m) / 1e12, 4), "gemv": m <= 8}
            for m in MS]
    return {"tensor": PREFIX, "N": N, "K": K, "groupSize": GROUP_SIZE,
            "convrotGroupsize": CONVROT, "cases": rows, "paths": PATHS,
            "reps": REPS, "seed": SEED, "comparisonM": COMPARISON_M,
            "note": "one encode at S=1643 calls this projection 64 times"}


def abba_schedule(paths: list[str], blocks: int) -> list[str]:
    """Palindrome per block: A B C C' C' C B A. Each path gets 2*blocks slots."""
    order: list[str] = []
    for _ in range(blocks):
        order.extend(paths)
        order.extend(reversed(paths))
    return order


def blocks_for_reps(reps: int) -> int:
    """A palette-symmetric schedule yields an even count; round up, report the real n."""
    return max(1, (int(reps) + 1) // 2)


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
    return "fatal"


def checkpoint_expectations() -> dict:
    return {
        ".weight": ("I8", [N, K // 2]),
        ".weight_s_rel": ("F8_E4M3", [N, K // GROUP_SIZE]),
        ".weight_s_channel": ("F32", [N]),
        ".weight_codebook": ("F32", [16]),
        ".comfy_quant": ("U8", [72]),
    }


def read_header(path: Path) -> dict:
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


def owner_alive(body: dict) -> bool:
    pid = body.get("owner_pid")
    return isinstance(pid, int) and pid > 1 and Path(f"/proc/{pid}").is_dir()


class Lease:
    def __init__(self, label: str):
        self.label = label
        self.owner = str(uuid.uuid4())
        self.path = LEASE

    def held_by_other(self) -> dict | None:
        try:
            body = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return None
        if not isinstance(body, dict) or body.get("owner_pid") == os.getpid():
            return None
        if body.get("prompt_id") or owner_alive(body):
            return body
        return None

    def take(self) -> None:
        other = self.held_by_other()
        if other is not None:
            raise SystemExit(f"a diagnostic lease is held by pid {other.get('owner_pid')} "
                             f"({other.get('label')}); refusing to compete")
        self.path.parent.mkdir(parents=True, exist_ok=True)
        body = {"owner": self.owner, "owner_pid": os.getpid(), "label": self.label,
                "started_at": time.time(), "expires_at": time.time() + 3600,
                "prompt_id": None, "evidence": "local/bench-te-w4a8.py"}
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(body, indent=1) + "\n")
        os.replace(tmp, self.path)

    def active(self) -> bool:
        try:
            return json.loads(self.path.read_text()).get("owner") == self.owner
        except (OSError, ValueError):
            return False

    def release(self) -> None:
        if not self.active():
            return
        self.path.unlink(missing_ok=True)


class Watch:
    """1 s RAM/GTT sampler and heartbeat for the external watchdog."""

    def __init__(self, heartbeat: Path, interval: float = 1.0):
        self.heartbeat = heartbeat
        self.interval = interval
        self.samples: list[dict] = []
        self.breach = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, name="te-bench-watch", daemon=True)

    def _touch(self) -> None:
        try:
            self.heartbeat.parent.mkdir(parents=True, exist_ok=True)
            self.heartbeat.write_text(str(time.time()))
        except OSError:
            pass

    def _run(self) -> None:
        streak = 0
        while not self._stop.wait(self.interval):
            ram, gtt = ram_free_mb(), gtt_mb()
            self.samples.append({"t": round(time.time(), 3), "ramFreeMB": ram, "gttMB": gtt})
            self._touch()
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
        self._touch()
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()


# ---------------------------------------------------------------- GPU work

def load_operands(torch, safe_open, device):
    with safe_open(str(CKPT), framework="pt", device="cpu") as f:
        return (f.get_tensor(PREFIX + ".weight").to(device),
                f.get_tensor(PREFIX + ".weight_s_rel").to(device),
                f.get_tensor(PREFIX + ".weight_s_channel").to(device),
                f.get_tensor(PREFIX + ".weight_codebook").to(device))


def build_paths(torch, ck, operands, dtype):
    qdata, s_rel, s_channel, codebook = operands
    kw = dict(qdata=qdata, s_rel=s_rel, s_channel=s_channel, codebook=codebook,
              bias=None, group_size=GROUP_SIZE, convrot_groupsize=CONVROT, out_dtype=dtype)
    cache = {"dense": None, "convert_s": None}

    def fused(x):
        return ck.w4a8_int8_linear(x, **kw)

    def eager(x):
        with ck.registry.use_backend("eager"):
            return ck.w4a8_int8_linear(x, **kw)

    def dense_cached(x):
        return torch.nn.functional.linear(x, cache["dense"])

    def dense_percall(x):
        w = ck.dequantize_w4a8_int8_weight(
            qdata, s_rel, s_channel, codebook=codebook, group_size=GROUP_SIZE,
            convrot_groupsize=CONVROT, output_dtype=dtype)
        return torch.nn.functional.linear(x, w)

    def convert_once():
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        cache["dense"] = ck.dequantize_w4a8_int8_weight(
            qdata, s_rel, s_channel, codebook=codebook, group_size=GROUP_SIZE,
            convrot_groupsize=CONVROT, output_dtype=dtype)
        torch.cuda.synchronize()
        cache["convert_s"] = time.perf_counter() - t0

    return ({"A_fused": fused, "B_eager": eager,
             "C_dense_cached": dense_cached, "C_dense_percall": dense_percall},
            convert_once, cache, kw)


def cosine(a, b) -> float:
    a, b = a.float().reshape(-1), b.float().reshape(-1)
    denom = (a.norm() * b.norm()).item()
    return 1.0 if denom == 0 else (a @ b).item() / denom


def _quantise(torch, ck, w, dtype, codebook: bool):
    """Quantise and normalise the API's return convention.

    comfy-kitchen returns `(qdata, s_rel, s_channel, codebook, correction)`, but for
    `codebook=True, symmetric=True` the fourth value is None and the **fifth** holds
    the 16-level codebook (fp16). Passing that back as `correction` is wrong and, if
    dropped, dequantises without a codebook. Map it explicitly, and hand the
    dequantiser an fp32 codebook as its constraints require.
    """
    qdata, s_rel, s_channel, cb, extra = ck.quantize_w4a8_int8_weight(
        w, group_size=GROUP_SIZE, convrot_groupsize=CONVROT,
        symmetric=True, codebook=codebook)
    correction = None
    if codebook:
        if cb is None and torch.is_tensor(extra) and extra.ndim == 1:
            cb, extra = extra, None
        if torch.is_tensor(cb):
            cb = cb.to(torch.float32)
        if extra is not None:
            correction = extra
    return qdata, s_rel, s_channel, cb, correction


def contract_check(torch, ck, dtype, device):
    """quantise -> dequantise must return the original basis, ConvRot included."""
    torch.manual_seed(SEED)
    w = torch.randn(256, 512, dtype=dtype, device=device)
    report = {}
    for label, use_codebook in (("codebook", True), ("uniform", False)):
        try:
            qdata, s_rel, s_channel, cb, correction = _quantise(torch, ck, w, dtype, use_codebook)
            back = ck.dequantize_w4a8_int8_weight(
                qdata, s_rel, s_channel, codebook=cb, correction=correction,
                group_size=GROUP_SIZE, convrot_groupsize=CONVROT, output_dtype=dtype)
            torch.cuda.synchronize()
            report[label] = {"cosine": round(cosine(back, w), 6),
                             "finite": bool(torch.isfinite(back).all()),
                             "codebookShape": None if cb is None else tuple(cb.shape)}
        except BaseException as exc:  # noqa: BLE001
            report[label] = {"error": f"{type(exc).__name__}: {exc}"}
    report["ok"] = all(isinstance(report[k], dict) and report[k].get("cosine", 0) >= 0.98
                       and report[k].get("finite") for k in ("codebook", "uniform"))
    return report


def measure(torch, fn, x, reps: int) -> dict:
    fn(x)                                     # one warm-up
    torch.cuda.synchronize()
    times, peak_alloc, peak_reserved = [], 0.0, 0.0
    for _ in range(reps):
        torch.cuda.reset_peak_memory_stats()
        t0 = time.perf_counter()
        fn(x)
        torch.cuda.synchronize()
        times.append((time.perf_counter() - t0) * 1000)
        peak_alloc = max(peak_alloc, torch.cuda.max_memory_allocated() / 2 ** 20)
        peak_reserved = max(peak_reserved, torch.cuda.max_memory_reserved() / 2 ** 20)
    med = statistics.median(times)
    return {"ms": round(med, 4), "min": round(min(times), 4), "max": round(max(times), 4),
            "n": len(times), "peakAllocMB": round(peak_alloc, 1),
            "peakReservedMB": round(peak_reserved, 1)}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--check-cpu", action="store_true")
    parser.add_argument("--contract-only", action="store_true")
    parser.add_argument("--reps", type=int, default=REPS)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--heartbeat", default=str(HEARTBEAT))
    parser.add_argument("--out", default="out/bench/te-w4a8-fused.json")
    args = parser.parse_args()

    p = plan()
    print(f"{p['tensor']}  N={N} K={K}  group={GROUP_SIZE} convrot={CONVROT}  seed={SEED}")
    for row in p["cases"]:
        print(f"  M={row['M']:<5} {row['tflops']:>8.4f} TFLOPs  "
              f"{'GEMV' if row['gemv'] else 'chunked GEMM'}")
    print(f"  schedule (4 paths, {blocks_for_reps(args.reps)} blocks): "
          f"{' '.join(abba_schedule(PATHS, 1))}")

    problems = verify_metadata(CKPT)
    for problem in problems:
        print(f"  ! {problem}")

    if args.check_cpu:
        return check_cpu()
    if args.contract_only:
        return contract_only(args)

    if not args.execute:
        print("\nplan only. --execute is not authorised.")
        return 0 if not problems else 1
    if problems:
        print("refusing to benchmark: the checkpoint shape/dtype assumptions do not hold")
        return 1

    running, pending = queue_state()
    if running or pending:
        print("refusing: the ComfyUI queue is not empty")
        return EXIT_INVALID
    if (ram_free_mb() or 0) < GUARD["ramFreeMinMB"]:
        print(f"refusing: only {ram_free_mb()} MB of RAM free")
        return EXIT_PRESSURE

    lease = Lease("W4A8 gate_proj benchmark")
    lease.take()
    if not lease.active():
        print("refusing: the diagnostic lease did not take effect")
        return EXIT_INVALID

    watch = Watch(Path(args.heartbeat))
    watch.start()

    def on_timeout(_sig, _frame):
        raise TimeoutError(f"benchmark exceeded {args.timeout}s")

    def on_term(_sig, _frame):
        raise SystemExit("terminated")

    signal.signal(signal.SIGALRM, on_timeout)
    signal.signal(signal.SIGTERM, on_term)
    signal.alarm(args.timeout)

    import torch
    import comfy_kitchen as ck
    from safetensors import safe_open

    results = {"plan": p, "repsRequested": args.reps, "device": None, "dtype": "torch.float16",
               "dispatch": {}, "contract": None, "cases": [], "phase2": None}
    exit_code = EXIT_OK
    device = torch.device("cuda")
    dtype = torch.float16
    try:
        # recheck ownership and health after the lease, right before any allocation
        running, pending = queue_state()
        if running or pending:
            raise RuntimeError("the queue became busy after the lease was taken")
        if watch.breach:
            raise RuntimeError("resource pressure before the first allocation")

        results["device"] = torch.cuda.get_device_name(0)
        results["dispatch"]["backends"] = ck.list_backends()
        results["contract"] = contract_check(torch, ck, dtype, device)
        if not results["contract"].get("ok"):
            raise RuntimeError(f"ConvRot contract check failed: {results['contract']}")

        operands = load_operands(torch, safe_open, device)
        paths, convert_once, cache, kw = build_paths(torch, ck, operands, dtype)

        # ---- stage 1: the fused path alone, all row counts
        fused_ok = True
        for m in MS:
            if watch.breach:
                results["cases"].append({"M": m, "abort": "resource pressure"})
                exit_code = EXIT_PRESSURE
                fused_ok = False
                break
            running, pending = queue_state()
            if running or pending:
                results["cases"].append({"M": m, "abort": "the queue is no longer empty"})
                exit_code = EXIT_INVALID
                fused_ok = False
                break

            gen = torch.Generator(device=device).manual_seed(SEED + m)
            x = torch.randn(m, K, dtype=dtype, device=device, generator=gen)
            torch.cuda.synchronize()
            try:
                selected = ck.registry.get_capable_backend("w4a8_int8_linear", {**kw, "x": x})
            except Exception as exc:  # noqa: BLE001
                selected = f"{type(exc).__name__}: {exc}"

            case = {"M": m, "selectedBackend": selected,
                    "workspace": workspace_of(ck, m, device)}
            try:
                case["paths"] = {"A_fused": measure(torch, paths["A_fused"], x, args.reps)}
                out = paths["A_fused"](x)
                torch.cuda.synchronize()
                case["validity"] = {"finite": bool(torch.isfinite(out).all())}
                if not case["validity"]["finite"]:
                    fused_ok = False
                    exit_code = EXIT_INVALID
            except BaseException as exc:  # noqa: BLE001
                kind = classify_error(exc)
                case["error"] = f"{kind}: {type(exc).__name__}: {exc}"
                case["paths"] = {"A_fused": {"error": case["error"]}}
                exit_code = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
                fused_ok = False
            case["ramFreeMB"] = ram_free_mb()
            case["gttMB"] = gtt_mb()
            results["cases"].append(case)
            print(json.dumps(case))
            del x
            write(args.out, results)
            if not fused_ok:
                break

        # ---- stage 2: comparisons, only after stage 1 is clean and the contract holds
        if fused_ok and not watch.breach:
            results["phase2"] = compare(torch, ck, paths, convert_once, cache, args, watch)
            if results["phase2"].get("exit"):
                exit_code = results["phase2"]["exit"]
        write(args.out, results)
    except TimeoutError as exc:
        results["abort"] = str(exc)
        exit_code = EXIT_TIMEOUT
    except BaseException as exc:  # noqa: BLE001
        kind = classify_error(exc)
        results["abort"] = f"{kind}: {type(exc).__name__}: {exc}"
        exit_code = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
    finally:
        signal.alarm(0)
        watch.stop()
        try:
            gc.collect()
            torch.cuda.synchronize()
            torch.cuda.empty_cache()
            del operands
        except BaseException:  # noqa: BLE001
            pass
        results["leaseReleased"] = True
        write(args.out, results)
        lease.release()
    return exit_code


def contract_only(args) -> int:
    """Run the ConvRot contract check alone, with the lease, and print it."""
    import torch
    import comfy_kitchen as ck

    running, pending = queue_state()
    if running or pending:
        print("refusing: the queue is not empty")
        return EXIT_INVALID
    lease = Lease("W4A8 contract probe")
    lease.take()
    try:
        report = contract_check(torch, ck, torch.float16, torch.device("cuda"))
        print(json.dumps(report, indent=1))
        return EXIT_OK if report.get("ok") else EXIT_INVALID
    except BaseException as exc:  # noqa: BLE001
        print(f"{type(exc).__name__}: {exc}")
        return EXIT_FATAL if classify_error(exc) == "fatal" else EXIT_UNSUPPORTED
    finally:
        gc.collect()
        torch.cuda.synchronize()
        torch.cuda.empty_cache()
        lease.release()


def workspace_of(ck, m, device) -> dict | str:
    try:
        from comfy_kitchen.backends.hip import _w4a8_chunk_cols
        cols = int(_w4a8_chunk_cols(m, N, K, device))
        return {"chunkCols": cols, "bytes": cols * K}
    except BaseException as exc:  # noqa: BLE001
        return f"unavailable: {type(exc).__name__}: {exc}"


def compare(torch, ck, paths, convert_once, cache, args, watch) -> dict:
    m = COMPARISON_M
    gen = torch.Generator(device="cuda").manual_seed(SEED + m)
    x = torch.randn(m, K, dtype=torch.float16, device="cuda", generator=gen)
    torch.cuda.synchronize()
    out = {"M": m, "order": abba_schedule(PATHS, blocks_for_reps(args.reps)),
           "validation": {}, "paths": {}}
    try:
        convert_once()
        out["denseConversionMs"] = round((cache["convert_s"] or 0) * 1000, 2)
        refs = {}
        for name in PATHS:
            if watch.breach:
                out["abort"] = "resource pressure"
                out["exit"] = EXIT_PRESSURE
                return out
            refs[name] = paths[name](x)
            torch.cuda.synchronize()
        out["validation"] = {
            "finite": {k: bool(torch.isfinite(v).all()) for k, v in refs.items()},
            "cosine": {"A_vs_B": round(cosine(refs["A_fused"], refs["B_eager"]), 6),
                       "A_vs_C_cached": round(cosine(refs["A_fused"], refs["C_dense_cached"]), 6),
                       "A_vs_C_percall": round(cosine(refs["A_fused"], refs["C_dense_percall"]), 6)},
        }
        cos = out["validation"]["cosine"]
        if not all(out["validation"]["finite"].values()):
            out["exit"] = EXIT_INVALID
            return out
        if cos["A_vs_B"] < COSINE_SAME_OP:
            out["exit"] = EXIT_INVALID
            out["reason"] = "the two backends disagree on the same operator"
            return out
        if cos["A_vs_C_cached"] < COSINE_MIN:
            out["exit"] = EXIT_INVALID
            out["reason"] = "the dense reference is not in the same ConvRot basis"
            return out

        timings: dict[str, list[float]] = {name: [] for name in PATHS}
        peaks: dict[str, dict] = {name: {"alloc": 0.0, "reserved": 0.0} for name in PATHS}
        for name in out["order"]:
            if watch.breach:
                out["abort"] = "resource pressure"
                out["exit"] = EXIT_PRESSURE
                break
            fn = paths[name]
            for _ in range(args.reps):
                torch.cuda.reset_peak_memory_stats()
                try:
                    fn(x)
                    torch.cuda.synchronize()
                    t0 = time.perf_counter()
                    fn(x)
                    torch.cuda.synchronize()
                except BaseException as exc:  # noqa: BLE001
                    kind = classify_error(exc)
                    out["paths"][name] = {"error": f"{kind}: {type(exc).__name__}: {exc}"}
                    if kind == "fatal":
                        out["exit"] = EXIT_FATAL
                        return out
                    break
                timings[name].append((time.perf_counter() - t0) * 1000)
                peaks[name]["alloc"] = max(peaks[name]["alloc"], torch.cuda.max_memory_allocated() / 2 ** 20)
                peaks[name]["reserved"] = max(peaks[name]["reserved"], torch.cuda.max_memory_reserved() / 2 ** 20)
        for name in PATHS:
            if name in out["paths"]:
                continue
            values = timings.get(name) or []
            if not values:
                out["paths"][name] = {"error": "not measured"}
                continue
            med = statistics.median(values)
            out["paths"][name] = {"ms": round(med, 4), "min": round(min(values), 4),
                                  "max": round(max(values), 4), "n": len(values),
                                  "tops": round((flops(N, K, m) / 1e12) / (med / 1000), 3),
                                  "peakAllocMB": round(peaks[name]["alloc"], 1),
                                  "peakReservedMB": round(peaks[name]["reserved"], 1)}
    except BaseException as exc:  # noqa: BLE001
        kind = classify_error(exc)
        out["error"] = f"{kind}: {type(exc).__name__}: {exc}"
        out["exit"] = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
    return out


def write(path: str, results: dict) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(results, indent=1) + "\n")


def check_cpu() -> int:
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
        print(f"  {name:<20} {str(t.dtype):<20} {tuple(t.shape)}  {t.numel() * t.element_size() / 1e6:.2f} MB")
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
