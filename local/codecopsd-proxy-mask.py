#!/usr/bin/env python3
"""Proxy measurement of CodecOPSD's codec-pruning keep mask, on CPU.

CodecOPSD decides a 32x32 token from x264's **coded** macroblock residuals (and
motion, which is zero for the single intra frame a picture is encoded as). That
signal comes from a patched FFmpeg distributed only as a compiled wheel
(`codecopsd-codec`); it is not installed here and installing it is not
authorised. This tool reproduces the same encoding decision *shape* with the
system ffmpeg and measures the **decoded** residual instead:

    encode (superfast, crf 35, gop 1, yuv444p, same x264 params)
    decode to rgb24
    per 32x32 token: mean |luma(src) - luma(decoded)|

Decoded error is larger and smoother than x264's coded residual (deblocking,
reconstruction), so the absolute keep rates here are a proxy, not the official
mask. The thresholds and their scaling are the official ones, taken from
`comfyui/codecopsd_lib/configs/codec_pruning.yaml`.

    python3 local/codecopsd-proxy-mask.py --images a.png b.png \
        --ref-image-size max --canvas 1280x704 --out out/codecopsd-proxy

CPU only. Writes per-image mask PNGs and a JSON summary.
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import tempfile
import time
from pathlib import Path

import numpy as np
from PIL import Image

TOKEN = 32
# codec_pruning.yaml: kinds.image
IMAGE_CFG = {"preset": "superfast", "crf": 35, "gop": 1,
             "motion_px": 4.0, "residual": 1.5, "residual_short_side": 1024}
# priority_drop / vlm_drop: pictures are threshold-only, the VLM scales both
# thresholds by 0.25 (minimax_h3_ref2va.yaml: "pictures at the image thresholds x 0.25")
VLM_SCALE = 0.25
CANVAS_MULTIPLE = 32
REF_IMAGE_SHORT_EDGE = 2048


def reference_resize(h: int, w: int, mode: str, canvas_w: int, canvas_h: int) -> tuple[int, int]:
    if mode == "match":
        scale = min(1.0, math.sqrt((canvas_w * canvas_h) / (w * h)))
    else:
        scale = min(1.0, REF_IMAGE_SHORT_EDGE / min(w, h))
    tw = max(CANVAS_MULTIPLE, round(w * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
    th = max(CANVAS_MULTIPLE, round(h * scale / CANVAS_MULTIPLE) * CANVAS_MULTIPLE)
    return th, tw


def luma(rgb: np.ndarray) -> np.ndarray:
    rgb = rgb.astype(np.float32)
    return 0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]


def encode_decode(rgb: np.ndarray, workdir: Path) -> tuple[np.ndarray, float]:
    h, w, _ = rgb.shape
    cfg = IMAGE_CFG
    out = workdir / "cond.mp4"
    threads = max(1, (h + 15) // 16 // 2)
    cmd = [
        "ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "rgb24",
        "-s", f"{w}x{h}", "-r", "16", "-i", "-", "-an", "-c:v", "libx264",
        "-preset", cfg["preset"], "-crf", str(cfg["crf"]), "-g", str(cfg["gop"]),
        "-threads", str(threads), "-pix_fmt", "yuv444p",
        "-x264-params", f"keyint={cfg['gop']}:min-keyint={cfg['gop']}:scenecut=0:bframes=0:ref=1:aq-mode=0",
        str(out),
    ]
    t0 = time.perf_counter()
    subprocess.run(cmd, input=np.ascontiguousarray(rgb).tobytes(), check=True)
    dec = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(out), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        check=True, capture_output=True,
    ).stdout
    elapsed = time.perf_counter() - t0
    return np.frombuffer(dec, np.uint8).reshape(h, w, 3), elapsed


def token_residual(src: np.ndarray, dec: np.ndarray) -> np.ndarray:
    h, w, _ = src.shape
    err = np.abs(luma(src) - luma(dec))
    gh, gw = h // TOKEN, w // TOKEN
    return err.reshape(gh, TOKEN, gw, TOKEN).mean(axis=(1, 3))


def hf_energy(src: np.ndarray) -> np.ndarray:
    """Independent proxy: mean absolute 4-neighbour Laplacian per token."""
    y = luma(src)
    yp = np.pad(y, 1, mode="edge")
    lap = np.abs(4 * yp[1:-1, 1:-1] - yp[:-2, 1:-1] - yp[2:, 1:-1] - yp[1:-1, :-2] - yp[1:-1, 2:])
    gh, gw = y.shape[0] // TOKEN, y.shape[1] // TOKEN
    return lap.reshape(gh, TOKEN, gw, TOKEN).mean(axis=(1, 3))


def thresholds(h: int, w: int) -> tuple[float, float]:
    cfg = IMAGE_CFG
    scale = (cfg["residual_short_side"] / max(cfg["residual_short_side"], min(h, w))) ** 0.5
    dit = cfg["residual"] * scale
    return dit, dit * VLM_SCALE


def grid_keep(keep: np.ndarray, cells: int = 4) -> list[list[float]]:
    gh, gw = keep.shape
    out = []
    for i in range(cells):
        row = []
        for j in range(cells):
            a, b = i * gh // cells, (i + 1) * gh // cells
            c, d = j * gw // cells, (j + 1) * gw // cells
            block = keep[a:b, c:d]
            row.append(round(float(block.mean()), 3) if block.size else 0.0)
        out.append(row)
    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--images", nargs="+", required=True)
    parser.add_argument("--ref-image-size", choices=["match", "max"], default="max")
    parser.add_argument("--canvas", default="1280x704")
    parser.add_argument("--out", required=True)
    args = parser.parse_args()

    canvas_w, canvas_h = (int(v) for v in args.canvas.split("x"))
    outdir = Path(args.out)
    outdir.mkdir(parents=True, exist_ok=True)
    pooled: list[np.ndarray] = []
    report = {"mode": args.ref_image_size, "canvas": args.canvas, "images": [],
              "note": "decoded-residual proxy, not the official coded-residual mask"}

    for name in args.images:
        path = Path(name)
        im = Image.open(path).convert("RGB")
        w, h = im.size
        th, tw = reference_resize(h, w, args.ref_image_size, canvas_w, canvas_h)
        resized = im.resize((tw, th), Image.LANCZOS)
        src = np.asarray(resized)
        with tempfile.TemporaryDirectory() as tmp:
            dec, elapsed = encode_decode(src, Path(tmp))
        residual = token_residual(src, dec)
        hf = hf_energy(src)
        dit_thr, vlm_thr = thresholds(th, tw)
        dit_keep = residual > dit_thr
        vlm_keep = residual > vlm_thr
        entry = {
            "image": path.name,
            "original": f"{w}x{h}",
            "encoded": f"{tw}x{th}",
            "grid": list(dit_keep.shape),
            "tokens": int(dit_keep.size),
            "ditThreshold": round(dit_thr, 3),
            "vlmThreshold": round(vlm_thr, 3),
            "ditKept": int(dit_keep.sum()),
            "ditKeptShare": round(float(dit_keep.mean()), 4),
            "vlmKept": int(vlm_keep.sum()),
            "vlmKeptShare": round(float(vlm_keep.mean()), 4),
            "residualMean": round(float(residual.mean()), 3),
            "residualP50": round(float(np.percentile(residual, 50)), 3),
            "residualP90": round(float(np.percentile(residual, 90)), 3),
            "hfMean": round(float(hf.mean()), 3),
            "hfKeptShareAtDit": round(float((hf > dit_thr).mean()), 4),
            "ditKeepGrid": grid_keep(dit_keep),
            "cpuSeconds": round(elapsed, 3),
        }
        report["images"].append(entry)
        pooled.append(residual.reshape(-1))
        # mask preview over the encoded image
        mask = np.asarray(Image.fromarray(dit_keep.astype(np.uint8) * 255).resize(
            (tw, th), Image.NEAREST)).astype(np.float32)[..., None] / 255.0
        overlay = (np.asarray(resized).astype(np.float32) * 0.35 + 255 * 0.25 * mask).clip(0, 255).astype(np.uint8)
        Image.fromarray(overlay).save(outdir / f"{path.stem}-dit-mask.png")
        print(f"{path.name}: {tw}x{th}  tokens {entry['tokens']}  "
              f"DiT keep {entry['ditKept']} ({entry['ditKeptShare']:.1%})  "
              f"VLM keep {entry['vlmKept']} ({entry['vlmKeptShare']:.1%})  "
              f"cpu {elapsed:.2f}s")

    total = sum(e["tokens"] for e in report["images"])
    dit = sum(e["ditKept"] for e in report["images"])
    vlm = sum(e["vlmKept"] for e in report["images"])
    report["totals"] = {
        "tokens": total,
        "ditKept": dit, "ditKeptShare": round(dit / total, 4),
        "vlmKept": vlm, "vlmKeptShare": round(vlm / total, 4),
        "cpuSeconds": round(sum(e["cpuSeconds"] for e in report["images"]), 2),
    }
    allres = np.concatenate(pooled) if pooled else np.zeros(1)
    curve = []
    for thr in (0.10, 0.25, 0.375, 0.50, 0.75, 1.00, 1.25, 1.50, 2.00, 3.00, 4.00):
        curve.append({"residualThreshold": thr,
                      "keptShare": round(float((allres > thr).mean()), 4)})
    report["thresholdCurve"] = curve
    report["residualPercentiles"] = {str(p_): round(float(np.percentile(allres, p_)), 3)
                                     for p_ in (10, 25, 50, 75, 90, 95, 99)}
    (outdir / "proxy-mask.json").write_text(json.dumps(report, indent=1) + "\n")
    print("threshold curve (kept share at a residual threshold):")
    for row in curve:
        print(f"  >{row['residualThreshold']:<5}  {row['keptShare']:.1%}")
    print(f"total {total} tokens: DiT keep {dit} ({dit/total:.1%}), VLM keep {vlm} ({vlm/total:.1%}), "
          f"cpu {report['totals']['cpuSeconds']}s")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
