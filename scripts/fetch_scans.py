#!/usr/bin/env python3
"""Download single manuscript folios from libraries that publish no IIIF manifest.

What it is for: the Neume Viewer shows local scans from `ui/public/scans/<siglum>/<folio>.jpg` when a
source has no IIIF manifest (see `documentation/MANUSCRIPT-TODO.md`, section 2.5). This script fetches
the folios listed in `scripts/scan_sources.json` and writes them in that layout.

Who it is for: maintainers of the Viewer's data. Start with `python3 scripts/fetch_scans.py --help`.

Sources handled (field `type` in `scan_sources.json`):
  hab         Herzog August Bibliothek Wolfenbüttel, WDB viewer (`diglib.hab.de`). The folio label is
              looked up in the viewer's image list, the full-size JPEG is downloaded.
  zoomify     Geese Book (`geesebook.asu.edu`): a Zoomify tile pyramid; the tiles of the largest level
              are stitched into one image. The folio label is looked up in the thumbnail page.
  manual      Not scripted (La 263: bot check). The entry only records the folios and how they were fetched.
  pdf         A PDF of page images (LMU Munich, Cim. 100); the PDF page of each folio is listed in the
              JSON file (`pdf_pages`) because the PDF carries no folio labels.

Output: a web-sized JPEG (long edge `--max-edge`, default 2600 px) in `--out` (default
`ui/public/scans`), and optionally the unchanged original in `--full-dir`. Already existing files are
skipped, so the script can be re-run. Requires Pillow; the `pdf` type also needs `pdfimages` (poppler).
"""
from __future__ import annotations

import argparse
import io
import json
import math
import re
import subprocess
import sys
import time
import urllib.parse
import urllib.request
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
APP = HERE.parent
USER_AGENT = "Mozilla/5.0 (scholarly manuscript research; polite single-folio download)"
PAUSE = 0.5  # seconds between requests to one server


def http_get(url: str, retries: int = 3) -> bytes:
    last: Exception | None = None
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=60) as resp:
                return resp.read()
        except Exception as exc:  # network errors are retried, the last one is raised
            last = exc
            time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"GET {url} failed: {last}")


def save(img: Image.Image, siglum: str, folio: str, out: Path, full_dir: Path | None, max_edge: int) -> None:
    img = img.convert("RGB")
    if full_dir:
        target = full_dir / siglum / f"{folio}.jpg"
        target.parent.mkdir(parents=True, exist_ok=True)
        img.save(target, "JPEG", quality=95)
    small = img.copy()
    if max(small.size) > max_edge:
        small.thumbnail((max_edge, max_edge), Image.LANCZOS)
    target = out / siglum / f"{folio}.jpg"
    target.parent.mkdir(parents=True, exist_ok=True)
    small.save(target, "JPEG", quality=88, optimize=True)
    print(f"  saved {target.relative_to(out.parent) if out.parent in target.parents else target}"
          f"  ({img.size[0]}x{img.size[1]} original)")


def hab(entry: dict, out: Path, full_dir: Path | None, max_edge: int) -> list[str]:
    """HAB WDB viewer: the image list of `show_image.php` maps folio labels to image numbers."""
    base = "https://diglib.hab.de"
    d = entry["dir"]
    html = http_get(f"{base}/show_image.php?dir={d}&image=00001").decode("utf-8", "replace")
    labels: dict[str, str] = {}
    for num, label in re.findall(r"<option value=\"\d+\"(?:selected)?>(\w+) \(([^)]+)\)", html):
        labels.setdefault(label, num)
    missing = []
    for folio in entry["folios"]:
        num = labels.get(folio)
        if not num:
            print(f"  NOT FOUND in the viewer's image list: {folio}")
            missing.append(folio)
            continue
        if (out / entry["siglum"] / f"{folio}.jpg").exists():
            print(f"  exists, skipped: {folio}")
            continue
        data = http_get(f"{base}/{d}/max/{num}.jpg")
        save(Image.open(io.BytesIO(data)), entry["siglum"], folio, out, full_dir, max_edge)
        time.sleep(PAUSE)
    return missing


def zoomify_levels(width: int, height: int, tile: int) -> list[tuple[int, int]]:
    """Tile grid (columns, rows) of every Zoomify level, smallest first."""
    sizes = [(width, height)]
    while sizes[-1][0] > tile or sizes[-1][1] > tile:
        w, h = sizes[-1]
        sizes.append((math.ceil(w / 2), math.ceil(h / 2)))
    sizes.reverse()
    return [(math.ceil(w / tile), math.ceil(h / tile)) for w, h in sizes]


def zoomify_image(tiles_url: str) -> Image.Image:
    props = http_get(f"{tiles_url}/ImageProperties.xml").decode()
    width = int(re.search(r'WIDTH="(\d+)"', props).group(1))
    height = int(re.search(r'HEIGHT="(\d+)"', props).group(1))
    tile = int(re.search(r'TILESIZE="(\d+)"', props).group(1))
    total = int(re.search(r'NUMTILES="(\d+)"', props).group(1))
    grid = zoomify_levels(width, height, tile)
    if sum(c * r for c, r in grid) != total:
        raise RuntimeError(f"{tiles_url}: tile count {sum(c * r for c, r in grid)} != NUMTILES {total}")
    z = len(grid) - 1
    before = sum(c * r for c, r in grid[:z])
    cols, rows = grid[z]
    canvas = Image.new("RGB", (width, height))
    for y in range(rows):
        for x in range(cols):
            group = (before + y * cols + x) // 256
            data = http_get(f"{tiles_url}/TileGroup{group}/{z}-{x}-{y}.jpg")
            canvas.paste(Image.open(io.BytesIO(data)), (x * tile, y * tile))
    return canvas


def zoomify(entry: dict, out: Path, full_dir: Path | None, max_edge: int) -> list[str]:
    """Geese Book: `thumbs.aspx` lists every page with its folio label; tiles sit in `tiles/<vol>/<p>/`."""
    base = "https://geesebook.asu.edu"
    missing = []
    for vol in entry["volumes"]:
        v = vol["volume"]
        page = http_get(f"{base}/thumbs.aspx%3Fv={v}&l=english.html").decode("utf-8", "replace")
        pages = {
            label: p
            for p, label in re.findall(r'name="p(-?\d+)"[^>]*><span>Volume [IV]+ - fol\. (\w+)</span>', page)
        }
        for folio in vol["folios"]:
            p = pages.get(folio)
            if p is None:
                print(f"  NOT FOUND in volume {v}: {folio}")
                missing.append(f"{v}:{folio}")
                continue
            name = vol.get("file_prefix", "") + folio
            if (out / entry["siglum"] / f"{name}.jpg").exists():
                print(f"  exists, skipped: {name}")
                continue
            img = zoomify_image(f"{base}/tiles/{v}/{p}")
            save(img, entry["siglum"], name, out, full_dir, max_edge)
    return missing


def pdf(entry: dict, out: Path, full_dir: Path | None, max_edge: int, pdf_path: Path | None) -> list[str]:
    """PDF of page images: extract the listed pages with `pdfimages` and convert them."""
    if not pdf_path or not pdf_path.exists():
        print(f"  PDF not given: pass --pdf <file> ({entry['url']}, about 1.3 GB)")
        return list(entry["pdf_pages"])
    missing = []
    tmp = out.parent / ".fetch_scans_tmp"
    tmp.mkdir(exist_ok=True)
    for folio, page in entry["pdf_pages"].items():
        if (out / entry["siglum"] / f"{folio}.jpg").exists():
            print(f"  exists, skipped: {folio}")
            continue
        prefix = tmp / f"p{page}"
        subprocess.run(["pdfimages", "-all", "-f", str(page), "-l", str(page), str(pdf_path), str(prefix)],
                       check=True)
        files = sorted(tmp.glob(f"p{page}-*"))
        if not files:
            missing.append(folio)
            continue
        biggest = max(files, key=lambda f: f.stat().st_size)
        save(Image.open(biggest), entry["siglum"], folio, out, full_dir, max_edge)
        for f in files:
            f.unlink()
    tmp.rmdir()
    return missing


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", type=Path, default=HERE / "scan_sources.json")
    ap.add_argument("--out", type=Path, default=APP / "ui" / "public" / "scans")
    ap.add_argument("--full-dir", type=Path, help="also keep the unchanged originals here (outside git)")
    ap.add_argument("--max-edge", type=int, default=2600, help="long edge of the saved web copy, in px")
    ap.add_argument("--pdf", type=Path, help="local copy of the LMU PDF (type pdf)")
    ap.add_argument("--review-dir", type=Path, help="target for entries marked review_only (alternatives to compare, not for the app)")
    ap.add_argument("--only", nargs="*", help="sigla to process (default: all)")
    args = ap.parse_args()

    entries = json.loads(args.config.read_text(encoding="utf-8"))["sources"]
    failures: dict[str, list[str]] = {}
    for entry in entries:
        if args.only and entry["siglum"] not in args.only:
            continue
        if entry.get("blocked"):
            print(f"[{entry['siglum']}] skipped: {entry['blocked']}")
            continue
        if entry["type"] == "manual":
            print(f"[{entry['siglum']}] skipped: fetched by hand in a browser, see the 'how' field")
            continue
        if entry.get("review_only") and not args.review_dir:
            print(f"[{entry['siglum']}] skipped: review_only entry needs --review-dir")
            continue
        out = args.review_dir if entry.get("review_only") else args.out
        print(f"[{entry['siglum']}] {entry['type']}")
        if entry["type"] == "hab":
            miss = hab(entry, out, args.full_dir, args.max_edge)
        elif entry["type"] == "zoomify":
            miss = zoomify(entry, out, args.full_dir, args.max_edge)
        elif entry["type"] == "pdf":
            miss = pdf(entry, out, args.full_dir, args.max_edge, args.pdf)
        else:
            raise SystemExit(f"unknown type {entry['type']}")
        if miss:
            failures[entry["siglum"]] = miss
    if failures:
        print("\nNot downloaded:", json.dumps(failures, ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
