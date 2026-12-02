#!/usr/bin/env python3
"""Index the imported South Park assets into the `south-park-suite-404` production.

The library lives in out/media/south-park (an allowed production media root), so each picture
is registered in place: category `characters` for character models, `environments` for
location models, tag `south-park`. Re-running is safe: an already indexed id is skipped.

Usage: index-southpark-production.py [--production south-park-suite-404] [--base http://127.0.0.1:3000]
                                      [--limit N] [--jobs 4]
"""
from __future__ import annotations

import argparse
import concurrent.futures as futures
import json
import re
import sys
import urllib.error
import urllib.request
from collections import Counter
from pathlib import Path

LIBRARY = Path("/home/zardoz/freefield/out/media/south-park")
INDEX = LIBRARY / "index.json"


def slug(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")[:80] or "asset"


def post(base: str, production: str, body: dict) -> tuple[int, str]:
    data = json.dumps(body).encode()
    req = urllib.request.Request(f"{base}/api/productions/{production}/assets", data=data, method="POST",
                                 headers={"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, ""
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")[:160]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--production", default="south-park-suite-404")
    ap.add_argument("--base", default="http://127.0.0.1:3000")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--jobs", type=int, default=4)
    args = ap.parse_args()

    assets = json.loads(INDEX.read_text())["assets"]
    jobs = []
    for asset in assets:
        folder = asset["folder"]
        rel = asset["file"].split("/", 1)[1] if asset["file"].startswith("media/") else asset["file"]
        path = LIBRARY / rel
        if not path.is_file():
            continue
        jobs.append({
            "id": f"sp-{'char' if folder == 'character-models' else 'loc'}-{slug(asset['name'])}",
            "kind": "image",
            "label": asset["name"],
            "path": str(path),
            "category": "characters" if folder == "character-models" else "environments",
            "tags": ["south-park", folder],
        })
    if args.limit:
        jobs = jobs[: args.limit]
    print(f"indexing {len(jobs)} assets into {args.production}", flush=True)

    counts: Counter = Counter()
    errors: list[str] = []

    def work(job: dict) -> tuple[int, str]:
        return post(args.base, args.production, job)

    with futures.ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for n, (code, message) in enumerate(pool.map(work, jobs), 1):
            counts[code] += 1
            if code not in (201, 200, 409):
                errors.append(f"{code}: {message}")
            if n % 100 == 0 or n == len(jobs):
                print(f"  {n}/{len(jobs)}", flush=True)

    print(f"done — {dict(counts)} — {len(errors)} errors")
    for line in errors[:6]:
        print("  !", line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
