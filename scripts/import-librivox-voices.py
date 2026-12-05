#!/usr/bin/env python3
"""Import the LibriVox character voices as a casting library.

3,713 one-clip voices (5-30 s, mono 24 kHz WAV) cut from LibriVox full-cast
dramatic readings, with a transcript and machine-read labels for every clip.

    python3 scripts/import-librivox-voices.py --download
    python3 scripts/import-librivox-voices.py --download --only cc0

Writes out/voices/index.json (served by /api/voices) and the clips under
out/voices/media. Everything stays local: out/ is never shipped.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

DATASET = "RPGForgeAI/librivox-character-voices"
BASE = f"https://huggingface.co/datasets/{DATASET}/resolve/main/"
ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "out" / "voices"
MEDIA = OUT / "media"
KEEP = ("character", "gender", "age", "delivery", "pitch_hz", "style", "description", "transcript",
        "duration_s", "book", "reader", "source", "license", "speaker")


def fetch(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 0:
        return
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url, timeout=120) as response, open(tmp, "wb") as handle:
        while chunk := response.read(1 << 16):
            handle.write(chunk)
    tmp.replace(dest)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--download", action="store_true", help="also fetch every clip (~3 GB)")
    parser.add_argument("--only", choices=["cc0", "cc-by"], help="restrict to one licence")
    parser.add_argument("--workers", type=int, default=8)
    args = parser.parse_args()

    OUT.mkdir(parents=True, exist_ok=True)
    MEDIA.mkdir(parents=True, exist_ok=True)
    metadata = OUT / "metadata.jsonl"
    fetch(BASE + "metadata.jsonl", metadata)
    rows = [json.loads(line) for line in metadata.read_text(encoding="utf-8").splitlines() if line.strip()]

    if args.only == "cc0":
        rows = [r for r in rows if r.get("license") == "cc0-1.0"]
    elif args.only == "cc-by":
        rows = [r for r in rows if r.get("license") == "cc-by-4.0"]

    def target(row: dict) -> Path:
        return MEDIA / os.path.basename(row["file_name"])

    if args.download:
        pending = [r for r in rows if not target(r).exists()]
        print(f"{len(rows)} voices, {len(pending)} to download", flush=True)
        with ThreadPoolExecutor(max_workers=args.workers) as pool:
            futures = {pool.submit(fetch, BASE + r["file_name"], target(r)): r for r in pending}
            for done, (future, row) in enumerate(futures.items(), 1):
                try:
                    future.result()
                except Exception as error:  # one bad clip must not stop the library
                    print(f"  ✗ {row['file_name']}: {error}", file=sys.stderr)
                if done % 200 == 0:
                    print(f"  {done}/{len(pending)}", flush=True)

    voices = []
    missing = 0
    for row in rows:
        name = os.path.basename(row["file_name"])
        if not (MEDIA / name).exists():
            missing += 1
            continue
        voices.append({"id": name[:-4], "file": name, "url": f"/api/voices/audio/{name}",
                       "path": f"out/voices/media/{name}",
                       **{key: row.get(key) for key in KEEP}})

    (OUT / "index.json").write_text(json.dumps({
        "source": f"https://huggingface.co/datasets/{DATASET}",
        "note": "LibriVox readers are public-domain volunteers; give a character a voice, "
                "do not pass a synthetic voice off as the reader.",
        "count": len(voices), "missing": missing, "voices": voices,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"index: {len(voices)} voices, {missing} clips not downloaded -> {OUT / 'index.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
