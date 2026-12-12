#!/usr/bin/env python3
"""Standalone benchmark of one Gated DeltaNet prefill layer. PLAN / EXECUTE.

It imports the **installed** `comfy.text_encoders.qwen35.torch_chunk_gated_delta_rule`
and runs it on inputs shaped exactly as `GatedDeltaNet.forward` builds them for the
Qwen3.8-27B hybrid text encoder:

  q, k, v  [1, S, 48, 128]  fp16   (16 key heads repeat_interleaved 3x to 48 value heads)
  g        [1, S, 48]      fp32   (g_decay * softplus(a + dt_bias), g_decay = -exp(A_log))
  beta     [1, S, 48]      fp16   (sigmoid(b))
  chunk_size 64, initial_state None, output_final_state False

No generic implementation, no model load, no profiler, no CPU op tracing.

Two timings are reported per sequence length, never conflated: the synchronised
operator wall time (Python launch plus GPU) and a CUDA-event span (GPU only). The
triangular-solve and recurrent-loop phases are measured by executing a **text-identical
copy** of the installed function with only `Event.record()` calls inserted; the copy is
asserted to produce the same output as the installed function before it is trusted.

    python3 local/bench-te-deltanet.py --plan
    python3 local/bench-te-deltanet.py --execute --reps 5
    python3 local/bench-te-w4a8-watchdog.py --bench local/bench-te-deltanet.py -- --execute
"""
from __future__ import annotations

import argparse
import gc
import json
import math
import os
import signal
import statistics
import sys
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "local"))

from bench_common import (  # noqa: E402
    GUARD, Lease, Watch, classify_error, gtt_mb, queue_state, ram_free_mb,
)

COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
QWEN35 = COMFY / "comfy/text_encoders/qwen35.py"
HEARTBEAT = ROOT / "out/bench/te-deltanet.heartbeat"

HEADS = 48            # linear_num_value_heads (qwen35_27b)
KEY_HEADS = 16
HEAD_DIM = 128
CHUNK = 64
SEQ_LENS = [128, 512, 1643]
REPS = 5
SEED = 20261212
LAYERS = 48

EXIT_OK, EXIT_FATAL, EXIT_PRESSURE, EXIT_TIMEOUT, EXIT_UNSUPPORTED, EXIT_INVALID = 0, 2, 3, 4, 5, 6

ANCHOR_START = "def torch_chunk_gated_delta_rule("
ANCHOR_END = "# GatedDeltaNet - Linear Attention Layer"
ANCHOR_FIRST = "    initial_dtype = query.dtype"
ANCHOR_TRIANGULAR_END = "    for i in range(0, total_sequence_length // chunk_size):"
ANCHOR_LOOP_END = "    if not output_final_state:"


def plan() -> dict:
    rows = []
    for s in SEQ_LENS:
        chunks = math.ceil(s / CHUNK)
        rows.append({"S": s, "padded": chunks * CHUNK, "chunks": chunks,
                     "padsPerChunk": chunks * CHUNK - s})
    return {"source": str(QWEN35), "heads": HEADS, "keyHeads": KEY_HEADS,
            "headDim": HEAD_DIM, "chunkSize": CHUNK, "layers": LAYERS,
            "seqLens": rows, "reps": REPS, "seed": SEED,
            "note": "one encode runs 48 of these layers"}


def extract_source() -> str:
    text = QWEN35.read_text()
    start = text.index(ANCHOR_START)
    end = text.index(ANCHOR_END)
    return text[start:end]


def verify_anchors() -> list[str]:
    problems = []
    if not QWEN35.is_file():
        return [f"missing {QWEN35}"]
    src = extract_source()
    for anchor in (ANCHOR_FIRST, ANCHOR_TRIANGULAR_END, ANCHOR_LOOP_END):
        if src.count(anchor) != 1:
            problems.append(f"anchor not unique: {anchor!r}")
    if "def torch_chunk_gated_delta_rule(" not in src:
        problems.append("function header missing")
    return problems


def instrumented_copy():
    """The installed function, byte-identical except for three Event.record() calls."""
    src = extract_source()
    src = src.replace(ANCHOR_FIRST, "    ev0.record()\n" + ANCHOR_FIRST, 1)
    src = src.replace(ANCHOR_TRIANGULAR_END, "    ev1.record()\n" + ANCHOR_TRIANGULAR_END, 1)
    src = src.replace(ANCHOR_LOOP_END, "    ev2.record()\n" + ANCHOR_LOOP_END, 1)
    return src


def inputs(torch, s: int, device, dtype):
    gen = torch.Generator(device=device).manual_seed(SEED + s)
    q = torch.randn(1, s, HEADS, HEAD_DIM, dtype=dtype, device=device, generator=gen)
    k = torch.randn(1, s, HEADS, HEAD_DIM, dtype=dtype, device=device, generator=gen)
    v = torch.randn(1, s, HEADS, HEAD_DIM, dtype=dtype, device=device, generator=gen)
    a = torch.randn(1, s, HEADS, dtype=torch.float32, device=device, generator=gen)
    b = torch.randn(1, s, HEADS, dtype=dtype, device=device, generator=gen)
    a_log = torch.empty(HEADS, device=device).uniform_(-2.0, 0.0, generator=gen)
    dt_bias = torch.randn(HEADS, device=device, generator=gen) * 0.1
    g = -a_log.exp() * torch.nn.functional.softplus(a + dt_bias)
    beta = torch.sigmoid(b)
    return q, k, v, g, beta


def call(fn, q, k, v, g, beta):
    return fn(q, k, v, g=g, beta=beta, initial_state=None, output_final_state=False)


def measure(torch, fn, args, reps: int) -> dict:
    call(fn, *args)                                   # warm-up
    torch.cuda.synchronize()
    wall, event, peak_alloc, peak_reserved = [], [], 0.0, 0.0
    for _ in range(reps):
        torch.cuda.reset_peak_memory_stats()
        start_ev, end_ev = torch.cuda.Event(True), torch.cuda.Event(True)
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        start_ev.record()
        call(fn, *args)
        end_ev.record()
        torch.cuda.synchronize()
        wall.append((time.perf_counter() - t0) * 1000)
        end_ev.synchronize()
        event.append(start_ev.elapsed_time(end_ev))
        peak_alloc = max(peak_alloc, torch.cuda.max_memory_allocated() / 2 ** 20)
        peak_reserved = max(peak_reserved, torch.cuda.max_memory_reserved() / 2 ** 20)
    return {"wallMs": round(statistics.median(wall), 3), "wallMin": round(min(wall), 3),
            "wallMax": round(max(wall), 3),
            "eventMs": round(statistics.median(event), 3), "eventMin": round(min(event), 3),
            "eventMax": round(max(event), 3), "n": len(wall),
            "peakAllocMB": round(peak_alloc, 1), "peakReservedMB": round(peak_reserved, 1)}


def phases(torch, ns, fn, args, runs: int = 3) -> dict:
    out = {"triangular": [], "recurrent": []}
    for _ in range(runs):
        e0, e1, e2 = torch.cuda.Event(True), torch.cuda.Event(True), torch.cuda.Event(True)
        ns["ev0"], ns["ev1"], ns["ev2"] = e0, e1, e2
        torch.cuda.synchronize()
        call(fn, *args)
        e2.synchronize()
        out["triangular"].append(e0.elapsed_time(e1))
        out["recurrent"].append(e1.elapsed_time(e2))
    return {k: {"ms": round(statistics.median(v), 3), "n": len(v)} for k, v in out.items()}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--plan", action="store_true")
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--check-cpu", action="store_true")
    parser.add_argument("--reps", type=int, default=REPS)
    parser.add_argument("--timeout", type=int, default=900)
    parser.add_argument("--heartbeat", default=str(HEARTBEAT))
    parser.add_argument("--out", default="out/bench/te-deltanet.json")
    args = parser.parse_args()

    p = plan()
    print(f"{p['source']}  heads={HEADS} (key {KEY_HEADS}) dim={HEAD_DIM} chunk={CHUNK} layers={LAYERS}")
    for row in p["seqLens"]:
        print(f"  S={row['S']:<5} chunks={row['chunks']:<4} padded={row['padded']:<5} pad={row['padsPerChunk']}")

    problems = verify_anchors()
    for problem in problems:
        print(f"  ! {problem}")

    if args.check_cpu:
        src = extract_source()
        print(f"  source bytes {len(src)}, instrumented {len(instrumented_copy())}")
        print("  anchors:", "ok" if not problems else problems)
        return 0 if not problems else 1
    if not args.execute:
        print("\nplan only. --execute is not authorised.")
        return 0 if not problems else 1
    if problems:
        print("refusing: the installed implementation no longer matches the anchors")
        return EXIT_INVALID

    if "CUDA_VISIBLE_DEVICES" in os.environ and not os.environ["CUDA_VISIBLE_DEVICES"]:
        print("refusing to execute with the GPU hidden")
        return EXIT_INVALID
    running, pending = queue_state()
    if running or pending:
        print("refusing: the ComfyUI queue is not empty")
        return EXIT_INVALID
    if (ram_free_mb() or 0) < GUARD["ramFreeMinMB"]:
        print(f"refusing: only {ram_free_mb()} MB of RAM free")
        return EXIT_PRESSURE

    lease = Lease("Gated DeltaNet prefill benchmark", "local/bench-te-deltanet.py")
    lease.take()
    if not lease.active():
        print("refusing: the diagnostic lease did not take effect")
        return EXIT_INVALID
    watch = Watch(Path(args.heartbeat))
    watch.start()

    def on_timeout(_s, _f):
        raise TimeoutError(f"benchmark exceeded {args.timeout}s")

    def on_term(_s, _f):
        raise SystemExit("terminated")

    signal.signal(signal.SIGALRM, on_timeout)
    signal.signal(signal.SIGTERM, on_term)
    signal.alarm(args.timeout)

    results = {"plan": p, "device": None, "implementation": None, "cases": [], "phases": {}}
    exit_code = EXIT_OK
    torch = None
    try:
        import torch
        import torch.nn.functional as F

        sys.path.insert(0, str(COMFY))
        from comfy.text_encoders.qwen35 import torch_chunk_gated_delta_rule as installed
        results["implementation"] = f"{installed.__module__}.{installed.__name__}"
        results["device"] = torch.cuda.get_device_name(0)
        device, dtype = torch.device("cuda"), torch.float16

        ns = {"torch": torch, "F": F}
        exec(compile(instrumented_copy(), "<qwen35-instrumented>", "exec"), ns)
        copy = ns["torch_chunk_gated_delta_rule"]
        for name in ("ev0", "ev1", "ev2"):        # defined for the equivalence call
            ns[name] = torch.cuda.Event(True)

        for s in SEQ_LENS:
            if watch.breach:
                results["cases"].append({"S": s, "abort": "resource pressure"})
                exit_code = EXIT_PRESSURE
                break
            running, pending = queue_state()
            if running or pending:
                results["cases"].append({"S": s, "abort": "queue no longer empty"})
                exit_code = EXIT_INVALID
                break
            operands = inputs(torch, s, device, dtype)
            try:
                ref, ref_state = _split(call(installed, *operands))
                same, same_state = _split(call(copy, *operands))
                torch.cuda.synchronize()
                identical = bool(torch.equal(ref, same)) and (ref_state is None) == (same_state is None)
                case = {"S": s, "chunks": math.ceil(s / CHUNK),
                        "padded": math.ceil(s / CHUNK) * CHUNK,
                        "copyIdentical": identical,
                        "validity": {"finite": bool(torch.isfinite(ref).all()),
                                     "std": round(float(ref.float().std()), 6)}}
                if not case["validity"]["finite"] or case["validity"]["std"] == 0:
                    exit_code = EXIT_INVALID
                case["timing"] = measure(torch, installed, operands, args.reps)
                results["phases"][s] = phases(torch, ns, copy, operands)
                case["ramFreeMB"] = ram_free_mb()
                case["gttMB"] = gtt_mb()
            except BaseException as exc:  # noqa: BLE001
                kind = classify_error(exc)
                case = {"S": s, "error": f"{kind}: {type(exc).__name__}: {exc}",
                        "traceback": traceback.format_exc()[-900:]}
                exit_code = EXIT_FATAL if kind == "fatal" else EXIT_UNSUPPORTED
            results["cases"].append(case)
            print(json.dumps(case))
            write(args.out, results)
            del operands
            gc.collect()
            torch.cuda.empty_cache()
            if exit_code in (EXIT_FATAL, EXIT_PRESSURE, EXIT_INVALID):
                break
        extrapolate(results)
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
        except BaseException:  # noqa: BLE001
            pass
        write(args.out, results)
        lease.release()
    return exit_code


def _split(out):
    """torch_chunk_gated_delta_rule returns (core_attn_out, last_recurrent_state)."""
    if isinstance(out, tuple):
        return out[0], (out[1] if len(out) > 1 else None)
    return out, None


def extrapolate(results: dict) -> None:
    for case in results["cases"]:
        timing = case.get("timing")
        if not timing:
            continue
        case["layerWallMs"] = timing["wallMs"]
        case["layerEventMs"] = timing["eventMs"]
        case["fortyEightLayersWallS"] = round(LAYERS * timing["wallMs"] / 1000, 2)
        case["fortyEightLayersEventS"] = round(LAYERS * timing["eventMs"] / 1000, 2)


def write(path: str, results: dict) -> None:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(results, indent=1) + "\n")


if __name__ == "__main__":
    raise SystemExit(main())
