#!/usr/bin/env python3
"""Import the MiniMax-H3 known-characters corpus into Riverfield.

Source: https://huggingface.co/datasets/malcolmrey/various  (h3-center/known-characters)
  INDEX.md      usable + on the fence (one row per character, one or two clips)
  INDEX_BAD.md  not usable

Output (never committed, served by /api/known-characters):
  out/known-characters/index.json        every character, status and clip list
  out/known-characters/media/<status>/   the clip, and <stem>.jpg next to it

Usage: import-known-characters.py [--status good,onthefence,bad] [--limit N] [--jobs N]
Resumable: an existing clip and poster are kept.
"""
from __future__ import annotations

import argparse
import concurrent.futures as futures
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

BASE = "https://huggingface.co/datasets/malcolmrey/various/resolve/main/h3-center/known-characters"
OUT = Path("/home/zardoz/freefield/out/known-characters")
ROW = re.compile(r"^\|\s*\*\*(?P<name>.+?)\*\*\s*\|\s*(?P<actor>.+?)\s*\|\s*(?P<franchise>.+?)\s*\|\s*(?P<clips>.+?)\s*\|\s*(?P<date>[\d-]+)\s*\|")
CLIP = re.compile(r"\[`(?P<file>[^`]+\.mp4)`\]\((?P<status>good|onthefence|bad)/")
POSTER_TIME = 1.6          # seconds into the clip; short H3 takes, early frame keeps the face
POSTER_WIDTH = 512


def fetch(url: str) -> bytes:
    with urllib.request.urlopen(url, timeout=60) as r:
        return r.read()


def slug(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return s or "character"


def parse_index(text: str) -> list[dict]:
    """One row per character. The status comes from the clip link's folder, because
    INDEX.md carries both the usable and the on-the-fence tables."""
    rows = []
    for line in text.splitlines():
        m = ROW.match(line.strip())
        if not m:
            continue
        found = [(c.group("file"), c.group("status")) for c in CLIP.finditer(m.group("clips"))]
        if not found:
            continue
        rows.append({
            "name": m.group("name").strip(),
            "actor": m.group("actor").strip(),
            "franchise": m.group("franchise").strip(),
            "status": found[0][1],
            "added": m.group("date").strip(),
            "clips": [f for f, _ in found],
        })
    return rows


def id_for(entry: dict, taken: set[str]) -> str:
    base = slug(entry["name"])
    candidate, n = base, 2
    while candidate in taken:
        candidate = f"{base}-{n}"
        n += 1
    taken.add(candidate)
    return candidate


def ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args], check=False,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def sharper(a: Path, b: Path) -> Path:
    """blurdetect's edge mean: the higher the sharper. Fall back to a."""
    def score(p: Path) -> float:
        out = subprocess.run(["ffmpeg", "-v", "info", "-i", str(p), "-vf", "blurdetect", "-f", "null", "-"],
                             capture_output=True, text=True).stderr
        m = re.findall(r"blur mean: ([0-9.]+)", out)
        return float(m[-1]) if m else 0.0
    try:
        return b if score(b) > score(a) else a
    except Exception:
        return a


def poster(clip: Path, target: Path) -> bool:
    """Two candidate frames, keep the sharper one as the 512-wide poster."""
    tmp = [target.with_suffix(f".c{i}.jpg") for i in (1, 2)]
    try:
        for path, t in zip(tmp, (max(0.4, POSTER_TIME - 0.6), POSTER_TIME + 0.6)):
            ffmpeg("-ss", f"{t:.2f}", "-i", str(clip), "-frames:v", "1",
                   "-vf", f"scale={POSTER_WIDTH}:-2:flags=lanczos", "-q:v", "4", str(path))
        existing = [p for p in tmp if p.exists() and p.stat().st_size > 0]
        if not existing:
            return False
        best = existing[0] if len(existing) == 1 else sharper(*existing)
        shutil.move(str(best), str(target))
        return True
    finally:
        for p in tmp:
            p.unlink(missing_ok=True)


def ensure_clip(entry: dict, stem: str, status: str, root: Path) -> dict:
    """Download the clip and its poster once. Returns the clip record."""
    media = root / "media" / status
    media.mkdir(parents=True, exist_ok=True)
    clip = media / stem
    if not (clip.exists() and clip.stat().st_size > 0):
        data = fetch(f"{BASE}/{status}/{stem}")
        tmp = clip.with_suffix(".part")
        tmp.write_bytes(data)
        tmp.replace(clip)
    art = media / f"{clip.stem}.jpg"
    if not (art.exists() and art.stat().st_size > 0):
        poster(clip, art)
    return {"file": stem, "clip": f"media/{status}/{stem}", "poster": f"media/{status}/{art.name}",
            "bytes": clip.stat().st_size}


def prompt_for(entry: dict) -> str:
    """The Director-ready scaffold; the canonical description replaces the placeholder later."""
    who = f"{entry['name']}, played by {entry['actor']}, from {entry['franchise']}"
    if entry["franchise"] == "Real Person / Celebrity":
        who = f"{entry['name']} ({entry['actor']})"
    return (
        f"subject: <Subject 1> is {who}.\n"
        "integrated_multimodal_description: [Shot 1] <style>, <shot size> of <Subject 1> "
        "<action>; <camera move>; <lighting and set>.\n"
        "overall_soundscape: <ambience and action sound>.\n"
        "non_diegetic_music: N/A"
    )


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--status", default="good,onthefence")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--jobs", type=int, default=6)
    args = ap.parse_args()
    wanted = [s.strip() for s in args.status.split(",") if s.strip()]

    OUT.mkdir(parents=True, exist_ok=True)
    # A partial run (one status at a time) must not drop what earlier runs imported.
    previous: dict[str, list[dict]] = {}
    try:
        for row in json.loads((OUT / "index.json").read_text()).get("characters", []):
            previous[row["id"]] = row.get("media") or []
    except Exception:
        pass
    entries: list[dict] = []
    taken: set[str] = set()
    sources = {"good": "INDEX.md", "onthefence": "INDEX.md", "bad": "INDEX_BAD.md"}
    text = {name: fetch(f"{BASE}/{name}").decode("utf-8", "replace") for name in set(sources.values())}
    for name in ("INDEX.md", "INDEX_BAD.md"):   # one pass per file; the row carries its status
        for row in parse_index(text[name]):
            row["id"] = id_for(row, taken)
            row["prompt"] = prompt_for(row)
            entries.append(row)
    print(f"index: {len(entries)} characters "
          + ", ".join(f"{s}={sum(1 for e in entries if e['status']==s)}" for s in ("good", "onthefence", "bad")))

    todo = [e for e in entries if e["status"] in wanted]
    if args.limit:
        todo = todo[: args.limit]
    jobs = [(e, stem) for e in todo for stem in e["clips"]]
    print(f"media: {len(jobs)} clips to fetch for {len(todo)} characters")

    def work(job: tuple[dict, str]) -> tuple[str, dict | None]:
        entry, stem = job
        try:
            return entry["id"], ensure_clip(entry, stem, entry["status"], OUT)
        except Exception as exc:  # keep going; report at the end
            return entry["id"], {"error": f"{stem}: {exc}"}

    done: dict[str, list[dict]] = {}
    errors: list[str] = []
    with futures.ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for n, (ident, record) in enumerate(pool.map(work, jobs), 1):
            if record and "error" in record:
                errors.append(record["error"])
            elif record:
                done.setdefault(ident, []).append(record)
            if n % 25 == 0 or n == len(jobs):
                print(f"  {n}/{len(jobs)}", flush=True)

    for entry in entries:
        entry["media"] = done.get(entry["id"]) or previous.get(entry["id"]) or []
    imported = sum(1 for entry in entries if entry["media"])
    (OUT / "index.json").write_text(json.dumps({
        "source": "huggingface.co/datasets/malcolmrey/various → h3-center/known-characters",
        "license": "WTFPL (files only; likeness and franchise rights are not granted)",
        "imported": imported, "errors": len(errors), "characters": entries,
    }, ensure_ascii=False, indent=1))
    print(f"wrote {OUT/'index.json'} — {imported} characters with media, {len(errors)} clip errors")
    for line in errors[:8]:
        print("  !", line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
