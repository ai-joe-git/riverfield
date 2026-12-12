#!/usr/bin/env python3
"""Submit one prepared Riverfield H3 graph to the isolated ComfyUI lab and record timings."""
from __future__ import annotations
import argparse, json, os, subprocess, sys, threading, time
from pathlib import Path
import requests

LAB = Path("/home/zardoz/riverflash-h3-lab")
BASE = LAB / "comfy-base"
API = "http://127.0.0.1:8195"

def ffprobe(path: Path):
    try:
        out = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries",
            "format=duration,size:stream=codec_type,width,height,r_frame_rate,nb_frames",
            "-of", "json", str(path)], text=True)
        d = json.loads(out)
        return {"duration": float(d["format"]["duration"]), "size": int(d["format"]["size"]),
                "streams": d.get("streams", [])}
    except Exception as e:
        return {"error": str(e)}

def rocm_sample(stop: threading.Event, samples: list):
    while not stop.is_set():
        try:
            out = subprocess.check_output(["rocm-smi", "--showuse", "--showmemuse", "--showpower", "--showtemp"],
                                          text=True, stderr=subprocess.DEVNULL, timeout=3)
            samples.append({"t": time.time(), "text": out})
        except Exception:
            pass
        stop.wait(2)

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--graph", required=True)
    ap.add_argument("--label", required=True)
    ap.add_argument("--ref", action="append", default=[])
    ap.add_argument("--timeout", type=int, default=1800)
    args = ap.parse_args()
    payload = json.loads(Path(args.graph).read_text())
    graph = payload["graph"]
    # Upload each referenced image with the basename used by the graph.
    for path in args.ref:
        p = Path(path)
        with p.open("rb") as f:
            r = requests.post(f"{API}/upload/image", files={"image": (p.name, f, "image/png")},
                              data={"overwrite": "true"}, timeout=60)
        r.raise_for_status()
        print("uploaded", p.name, r.json())
    client_id = f"riverflash-{args.label}-{int(time.time())}"
    t0 = time.time()
    r = requests.post(f"{API}/prompt", json={"prompt": graph, "client_id": client_id}, timeout=60)
    if r.status_code != 200:
        print("submit failed", r.status_code, r.text[:2000]); sys.exit(2)
    prompt_id = r.json()["prompt_id"]
    print("prompt", prompt_id, "submitted", f"{t0:.3f}")
    samples = []
    stop = threading.Event()
    th = threading.Thread(target=rocm_sample, args=(stop, samples), daemon=True)
    th.start()
    entry = None
    while time.time() - t0 < args.timeout:
        time.sleep(1)
        h = requests.get(f"{API}/history/{prompt_id}", timeout=10)
        if h.status_code == 200 and h.json().get(prompt_id):
            entry = h.json()[prompt_id]
            status = entry.get("status", {})
            if status.get("completed") or status.get("status_str") in ("success", "error"):
                break
    stop.set()
    t1 = time.time()
    elapsed = t1 - t0
    result = {"label": args.label, "prompt_id": prompt_id, "start": t0, "end": t1,
              "elapsed_seconds": elapsed, "graph": args.graph, "refs": args.ref,
              "status": (entry or {}).get("status"), "outputs": (entry or {}).get("outputs"),
              "rocm_samples": [{"t": s["t"] - t0, "text": s["text"]} for s in samples[-30:]]}
    # Find generated video in the lab output tree.
    videos = sorted((BASE / "output").rglob("*.mp4"), key=lambda p: p.stat().st_mtime)
    if videos:
        result["latest_video"] = str(videos[-1])
        result["video"] = ffprobe(videos[-1])
    result_path = LAB / "results" / f"{args.label}.json"
    result_path.write_text(json.dumps(result, indent=2))
    print(json.dumps({k: result.get(k) for k in ("label", "prompt_id", "elapsed_seconds", "video")}, indent=2))
    print("result", result_path)

if __name__ == "__main__":
    main()
