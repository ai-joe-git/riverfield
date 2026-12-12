#!/usr/bin/env python3
"""Compare two videos with ffmpeg PSNR/SSIM and save side-by-side frames."""
from __future__ import annotations
import argparse, json, re, subprocess
from pathlib import Path

def run(cmd):
    p = subprocess.run(cmd, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    return p.returncode, p.stdout

def parse(text, key):
    m = re.search(rf"{key}\s+(?:average:)?([0-9.]+|inf)", text, re.I)
    return m.group(1) if m else None

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("reference")
    ap.add_argument("test")
    ap.add_argument("--out", default=None)
    ap.add_argument("--frames", default="1,3,5")
    args = ap.parse_args()
    ref, test = Path(args.reference), Path(args.test)
    out = Path(args.out or "/home/zardoz/riverflash-h3-lab/results/compare")
    out.mkdir(parents=True, exist_ok=True)
    rc, psnr = run(["ffmpeg", "-hide_banner", "-i", str(ref), "-i", str(test),
                    "-lavfi", "psnr", "-f", "null", "-"])
    rc2, ssim = run(["ffmpeg", "-hide_banner", "-i", str(ref), "-i", str(test),
                     "-lavfi", "ssim", "-f", "null", "-"])
    result = {"reference": str(ref), "test": str(test),
              "psnr_average": parse(psnr, "average"), "ssim_all": parse(ssim, "All")}
    # Save one frame from each at the requested seconds, side by side.
    for t in args.frames.split(","):
        for name, src in (("ref", ref), ("test", test)):
            frame = out / f"{name}-{t}s.png"
            run(["ffmpeg", "-hide_banner", "-y", "-ss", t, "-i", str(src), "-frames:v", "1", str(frame)])
        run(["ffmpeg", "-hide_banner", "-y", "-i", str(out / f"ref-{t}s.png"), "-i", str(out / f"test-{t}s.png"),
             "-filter_complex", "hstack=inputs=2", str(out / f"compare-{t}s.png")])
    print(json.dumps(result, indent=2))
    (out / "comparison.json").write_text(json.dumps(result, indent=2))

if __name__ == "__main__":
    main()
