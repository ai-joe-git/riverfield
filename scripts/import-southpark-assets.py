#!/usr/bin/env python3
"""Import the South Park show-asset categories from southpark.wiki.gg into Riverfield.

The wiki's robots.txt carries `Content-Signal: search=yes, ai-train=no, use=reference`:
these files are fetched once as generation references, never as training data.

Categories (Category:Show_Assets children):
  Character Models   4,338 files    Location Models   669 files

Output (local only, never committed):
  out/south-park/<category>/<slug>.<ext>   the original asset
  out/south-park/<category>/<slug>.jpg     a 320px still for the grid
  out/south-park/index.json                the manifest, merged across runs

Usage: import-southpark-assets.py [--categories "Character Models,Location Models"]
                                  [--limit N] [--jobs N] [--no-thumbs]
"""
from __future__ import annotations

import argparse
import concurrent.futures as futures
import json
import re
import subprocess
import sys
import time
import unicodedata
import urllib.parse
import urllib.request
from pathlib import Path

API = "https://southpark.wiki.gg/api.php"
UA = "RiverfieldAssetImport/1.0 (personal reference library; +https://riverfield.local)"
OUT = Path("/home/zardoz/freefield/out/media/south-park")
THUMB_WIDTH = 320
BATCH = 50                       # MediaWiki's limit for imageinfo titles
CATEGORIES = ("Character Models", "Location Models")
SKIP_EXT = {".svg", ".webm", ".mp4", ".ogg"}


def api(params: dict) -> dict:
    query = urllib.parse.urlencode({**params, "format": "json"})
    req = urllib.request.Request(f"{API}?{query}", headers={"User-Agent": UA})
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                return json.load(r)
        except Exception:
            if attempt == 2:
                raise
            time.sleep(1.5 * (attempt + 1))
    return {}


def slug(text: str, limit: int = 90) -> str:
    text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    text = re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-").lower()
    return (text or "asset")[:limit]


def category_files(category: str) -> list[str]:
    titles, cont = [], None
    while True:
        params = {"action": "query", "list": "categorymembers", "cmtitle": f"Category:{category}", "cmlimit": "500"}
        if cont:
            params["cmcontinue"] = cont
        data = api(params)
        titles += [m["title"] for m in data.get("query", {}).get("categorymembers", []) if m.get("ns") == 6]
        cont = data.get("continue", {}).get("cmcontinue")
        if not cont:
            return titles


def image_info(titles: list[str]) -> list[dict]:
    rows = []
    for start in range(0, len(titles), BATCH):
        data = api({"action": "query", "titles": "|".join(titles[start:start + BATCH]),
                    "prop": "imageinfo", "iiprop": "url|size|mime"})
        print(f"  metadata {min(start + BATCH, len(titles))}/{len(titles)}", flush=True)
        for page in data.get("query", {}).get("pages", {}).values():
            info = (page.get("imageinfo") or [{}])[0]
            if not info.get("url"):
                continue
            rows.append({"title": page["title"], "url": info["url"], "width": info.get("width"),
                         "height": info.get("height"), "bytes": info.get("size"), "mime": info.get("mime")})
        time.sleep(0.2)               # a civil pace on a community wiki
    return rows


def download(url: str, target: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    tmp = target.with_suffix(target.suffix + ".part")
    with urllib.request.urlopen(req, timeout=120) as r, open(tmp, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)
    tmp.replace(target)


def thumb(source: Path, target: Path) -> None:
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(source), "-vf", f"scale={THUMB_WIDTH}:-2:flags=lanczos",
                    "-frames:v", "1", "-q:v", "5", str(target)],
                   check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--categories", default=",".join(CATEGORIES))
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--jobs", type=int, default=6)
    ap.add_argument("--no-thumbs", action="store_true")
    args = ap.parse_args()
    wanted = [c.strip() for c in args.categories.split(",") if c.strip()]

    OUT.mkdir(parents=True, exist_ok=True)
    previous: dict[str, dict] = {}
    try:
        for row in json.loads((OUT / "index.json").read_text()).get("assets", []):
            previous[row["id"]] = row
    except Exception:
        pass

    assets: list[dict] = []
    for category in wanted:
        folder = slug(category)
        titles = category_files(category)
        print(f"{category}: {len(titles)} files", flush=True)
        infos = image_info(titles)
        for info in infos:
            title = re.sub(r"^(?:File|Image):", "", info["title"], flags=re.I)
            stem = Path(title).stem
            ext = Path(title).suffix.lower()
            if ext in SKIP_EXT:
                continue
            assets.append({
                "id": f"{folder}/{slug(stem)}", "name": stem, "category": category, "folder": folder,
                "ext": ext.lstrip("."), "width": info["width"], "height": info["height"],
                "bytes": info["bytes"], "source": info["url"].replace(" ", "_"),
            })
    # the same file name can exist in both categories; keep the first, drop duplicates by folder+slug
    seen, unique = set(), []
    for asset in assets:
        if asset["id"] in seen:
            continue
        seen.add(asset["id"])
        unique.append(asset)
    assets = unique
    if args.limit:
        assets = assets[: args.limit]
    print(f"to fetch: {len(assets)} assets", flush=True)

    def work(asset: dict) -> tuple[str, dict | None]:
        try:
            folder = OUT / asset["folder"]
            folder.mkdir(parents=True, exist_ok=True)
            full = folder / f"{asset['id'].split('/')[1]}.{asset['ext']}"
            art = folder / f"{asset['id'].split('/')[1]}.jpg"
            if not (full.exists() and full.stat().st_size > 0):
                download(asset["source"], full)
            if not args.no_thumbs and not (art.exists() and art.stat().st_size > 0):
                thumb(full, art)
            record = dict(asset)
            record["file"] = f"media/{asset['folder']}/{full.name}"
            record["thumb"] = None if args.no_thumbs else f"media/{asset['folder']}/{art.name}"
            record["bytes"] = full.stat().st_size
            return asset["id"], record
        except Exception as exc:
            return asset["id"], {"error": f"{asset['name']}: {exc}"}

    done: dict[str, dict] = {}
    errors: list[str] = []
    with futures.ThreadPoolExecutor(max_workers=max(1, args.jobs)) as pool:
        for n, (ident, record) in enumerate(pool.map(work, assets), 1):
            if record and "error" in record:
                errors.append(record["error"])
            elif record:
                done[ident] = record
            if n % 100 == 0 or n == len(assets):
                print(f"  {n}/{len(assets)}", flush=True)

    for asset in assets:
        asset.update({k: v for k, v in (done.get(asset["id"]) or {}).items() if k in ("file", "thumb", "bytes")})
    merged = {**{k: v for k, v in previous.items() if k not in {a["id"] for a in assets}}, **{a["id"]: a for a in assets if a.get("file")}}
    (OUT / "index.json").write_text(json.dumps({
        "source": "southpark.wiki.gg Category:Show_Assets",
        "note": "Content-Signal: search=yes, ai-train=no, use=reference. Personal reference library; South Park assets remain Paramount's.",
        "imported": len(merged), "errors": len(errors),
        "categories": sorted({a["category"] for a in merged.values()}),
        "assets": sorted(merged.values(), key=lambda a: (a["category"], a["name"].lower())),
    }, ensure_ascii=False, indent=1))
    print(f"wrote {OUT/'index.json'} — {len(merged)} assets, {len(errors)} errors")
    for line in errors[:6]:
        print("  !", line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
