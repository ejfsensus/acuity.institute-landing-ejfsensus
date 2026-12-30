#!/usr/bin/env python3
"""Incremental content-addressed slide capture and texture-atlas packer for
Acuity Open Library visual overviews and standalone widescreen presentations.

Keyed by each deck PDF's 64-hex SHA-256 so unchanged decks are never re-rendered.
Uses pypdfium2 (PDFium) and Pillow to produce:
  - Tier 1: Packed 8x6 cover atlas WebP sheets (480x270 tiles, max 3840x1620)
  - Tier 2: Per-deck 1280x720 hero cover WebP and 1920x720 (3x2) 6-slide chapter strip WebP
  - Dominant 2-color palette extraction for ambient WebGL lighting

Examples:
  python3 scripts/generate-overview-gallery.py --dry-run
  python3 scripts/generate-overview-gallery.py --limit 5 --emit-local-strips
  python3 scripts/generate-overview-gallery.py --ids overview-tao-te-ching-legge --emit-local-strips
  python3 scripts/generate-overview-gallery.py --concurrency 4 --upload
"""

from __future__ import annotations

import argparse
import colorsys
import concurrent.futures
import datetime as dt
import hashlib
import io
import json
import os
import pathlib
import re
import sys
import threading
import time
import urllib.error
import urllib.request
from typing import Any

from PIL import Image, ImageOps

DEFAULT_OVERVIEWS = "content/library-overviews.json"
DEFAULT_CATALOGUE = "src/data/libraryCatalogue.json"
DEFAULT_REGISTRY = "content/library-r2-registry.json"
DEFAULT_MANIFEST = "content/library-overview-gallery.json"
DEFAULT_CLIENT_MANIFEST = "src/data/libraryOverviewGallery.json"
DEFAULT_LOCAL_ART_DIR = "public/library/overview-art"
DEFAULT_CACHE_DIR = "build/overview-gallery-cache"
DEFAULT_BASE_URL = "https://assets.acuity.institute"

ATLAS_COLS = 8
ATLAS_ROWS = 6
TILES_PER_SHEET = ATLAS_COLS * ATLAS_ROWS
TILE_W, TILE_H = 480, 270
HERO_W, HERO_H = 1280, 720
STRIP_COLS, STRIP_ROWS = 3, 2
STRIP_CELL_W, STRIP_CELL_H = 640, 360
STRIP_W, STRIP_H = STRIP_COLS * STRIP_CELL_W, STRIP_ROWS * STRIP_CELL_H
VOID_RGB = (9, 9, 15)  # #09090f Acuity obsidian void
FALLBACK_PALETTE = ["#d4a843", "#8c6d32"]
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
USER_AGENT = "Acuity-Overview-Gallery/1.0"

_PDFIUM_LOCK = threading.Lock()


def select_sample_pages(num_pages: int, max_samples: int = 6) -> list[int]:
    """Return sorted 1-indexed representative slide numbers."""
    if num_pages < 1:
        raise ValueError(f"Deck must have at least 1 page, got {num_pages}")
    if max_samples < 1:
        raise ValueError("max_samples must be >= 1")
    if num_pages <= max_samples:
        return list(range(1, num_pages + 1))
    if max_samples == 1:
        return [1]
    picks = {1, num_pages}
    steps = max_samples - 1
    for i in range(1, steps):
        picks.add(round(1 + i * (num_pages - 1) / steps))
    # Guarantee sorted unique list of length <= max_samples (and == max_samples when num_pages >= max_samples).
    ordered = sorted(picks)
    if len(ordered) < max_samples:
        for p in range(2, num_pages):
            if p not in picks:
                picks.add(p)
                if len(picks) == max_samples:
                    break
        ordered = sorted(picks)
    return ordered[:max_samples]


def fit_to_canvas(image: Image.Image, target_w: int, target_h: int, bg: tuple[int, int, int] = VOID_RGB) -> Image.Image:
    """Resize preserving aspect ratio and letterbox cleanly onto a target RGB canvas."""
    rgb = image.convert("RGB")
    fitted = ImageOps.contain(rgb, (target_w, target_h), method=Image.Resampling.LANCZOS)
    if fitted.size == (target_w, target_h):
        return fitted
    canvas = Image.new("RGB", (target_w, target_h), bg)
    offset = ((target_w - fitted.width) // 2, (target_h - fitted.height) // 2)
    canvas.paste(fitted, offset)
    return canvas


def _hex_rgb(r: float, g: float, b: float) -> str:
    return f"#{max(0, min(255, round(r * 255))):02x}{max(0, min(255, round(g * 255))):02x}{max(0, min(255, round(b * 255))):02x}"


def extract_palette(image: Image.Image) -> list[str]:
    """Extract a harmonious [primaryHex, secondaryHex] accent palette from a slide image."""
    sample = image.convert("RGB").resize((64, 36), Image.Resampling.BILINEAR)
    buckets: dict[int, list[tuple[float, float, float, float]]] = {}
    pixels = sample.get_flattened_data() if hasattr(sample, "get_flattened_data") else sample.getdata()
    for r, g, b in pixels:
        rf, gf, bf = r / 255.0, g / 255.0, b / 255.0
        h, s, v = colorsys.rgb_to_hsv(rf, gf, bf)
        if v < 0.14 or (v > 0.92 and s < 0.10):
            continue
        if s < 0.12:
            continue
        bucket = int(h * 18) % 18
        weight = 0.25 + s * 1.15 + v * 0.45
        buckets.setdefault(bucket, []).append((rf, gf, bf, weight))

    if not buckets:
        return list(FALLBACK_PALETTE)

    ranked = sorted(
        buckets.items(),
        key=lambda kv: sum(item[3] for item in kv[1]),
        reverse=True,
    )

    def avg_color(entries: list[tuple[float, float, float, float]]) -> str:
        total_w = sum(item[3] for item in entries) or 1.0
        rr = sum(item[0] * item[3] for item in entries) / total_w
        gg = sum(item[1] * item[3] for item in entries) / total_w
        bb = sum(item[2] * item[3] for item in entries) / total_w
        # Gently lift dark extracted tones so ambient radial light stays legible on #09090f.
        h, s, v = colorsys.rgb_to_hsv(rr, gg, bb)
        v = max(0.42, min(0.86, v))
        s = max(0.24, min(0.78, s))
        return _hex_rgb(*colorsys.hsv_to_rgb(h, s, v))

    primary_bucket, primary_entries = ranked[0]
    primary = avg_color(primary_entries)
    secondary = None
    for bucket, entries in ranked[1:]:
        dist = min(abs(bucket - primary_bucket), 18 - abs(bucket - primary_bucket))
        if dist >= 2:
            secondary = avg_color(entries)
            break
    if not secondary:
        # Derive a quiet darker harmonic companion.
        pr, pg, pb = (int(primary[i : i + 2], 16) / 255.0 for i in (1, 3, 5))
        h, s, v = colorsys.rgb_to_hsv(pr, pg, pb)
        secondary = _hex_rgb(*colorsys.hsv_to_rgb((h + 0.08) % 1.0, max(0.2, s * 0.8), max(0.28, v * 0.65)))
    return [primary, secondary]


def encode_webp(image: Image.Image, quality: int = 80, method: int = 4) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format="WEBP", quality=quality, method=method)
    return buf.getvalue()


def render_pdf_slides(pdf_bytes: bytes, max_samples: int = 6) -> tuple[int, float, list[int], list[Image.Image]]:
    """Render selected pages from PDF bytes to RGB PIL images via PDFium."""
    import pypdfium2 as pdfium  # Imported lazily so --dry-run works cleanly.

    with _PDFIUM_LOCK:
        doc = pdfium.PdfDocument(pdf_bytes)
        try:
            num_pages = len(doc)
            if num_pages < 1:
                raise ValueError("PDF contains zero pages")
            sample_pages = select_sample_pages(num_pages, max_samples)
            first_w, first_h = doc.get_page_size(0)
            aspect = round(float(first_w) / max(1.0, float(first_h)), 4)
            images: list[Image.Image] = []
            for page_num in sample_pages:
                page = doc[page_num - 1]
                try:
                    pw, ph = page.get_size()
                    # Target >= 1280px wide for slide 1 (hero), >= 640px for subsequent strip slides.
                    target_w = HERO_W if page_num == sample_pages[0] else STRIP_CELL_W
                    target_h = HERO_H if page_num == sample_pages[0] else STRIP_CELL_H
                    scale = max(target_w / max(1.0, pw), target_h / max(1.0, ph))
                    scale = max(0.5, min(3.0, scale))
                    bitmap = page.render(scale=scale, may_draw_forms=False)
                    try:
                        pil_img = bitmap.to_pil().convert("RGB")
                        images.append(pil_img)
                    finally:
                        bitmap.close()
                finally:
                    page.close()
            return num_pages, aspect, sample_pages, images
        finally:
            doc.close()


def build_chapter_strip(slides: list[Image.Image]) -> Image.Image:
    """Pack up to 6 slides into a 3x2 grid of 640x360 cells."""
    strip = Image.new("RGB", (STRIP_W, STRIP_H), VOID_RGB)
    for idx, slide in enumerate(slides[: STRIP_COLS * STRIP_ROWS]):
        cell = fit_to_canvas(slide, STRIP_CELL_W, STRIP_CELL_H)
        col = idx % STRIP_COLS
        row = idx // STRIP_COLS
        strip.paste(cell, (col * STRIP_CELL_W, row * STRIP_CELL_H))
    return strip


def save_json_atomic(path: pathlib.Path, data: Any, compact: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    if compact:
        text = json.dumps(data, ensure_ascii=False, separators=(",", ":"), sort_keys=True) + "\n"
    else:
        text = json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def fetch_pdf_bytes(deck: dict[str, Any], local_pdf_dir: pathlib.Path | None) -> bytes:
    expected_sha = deck["pdfSha256"]
    expected_bytes = deck.get("bytes")
    if local_pdf_dir:
        candidate = local_pdf_dir / f"{expected_sha}.pdf"
        if candidate.is_file():
            data = candidate.read_bytes()
            if expected_bytes is not None and len(data) != expected_bytes:
                raise ValueError(f"Local PDF size mismatch: expected {expected_bytes}, got {len(data)}")
            actual_sha = hashlib.sha256(data).hexdigest()
            if actual_sha != expected_sha:
                raise ValueError(f"Local PDF SHA-256 mismatch: expected {expected_sha}, got {actual_sha}")
            return data

    url = deck["pdfUrl"]
    delay = 1.5
    last_exc: Exception | None = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=180) as resp:
                data = resp.read()
            if expected_bytes is not None and len(data) != expected_bytes:
                raise ValueError(f"PDF size mismatch: expected {expected_bytes}, got {len(data)}")
            actual_sha = hashlib.sha256(data).hexdigest()
            if actual_sha != expected_sha:
                raise ValueError(f"PDF SHA-256 mismatch: expected {expected_sha}, got {actual_sha}")
            if not data.startswith(b"%PDF-"):
                raise ValueError("Downloaded bytes do not start with %PDF-")
            return data
        except urllib.error.HTTPError as exc:
            last_exc = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt < 3:
                time.sleep(min(delay, 15.0))
                delay *= 2
                continue
            raise
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            if attempt < 3:
                time.sleep(min(delay, 15.0))
                delay *= 2
                continue
            raise
    assert last_exc is not None
    raise last_exc


def upload_to_r2_ingest(
    key: str,
    body: bytes,
    sha256_hex: str,
    content_type: str,
    upload_url: str,
    token: str,
) -> None:
    target = f"{upload_url.rstrip('/')}/publish/{key}"
    req = urllib.request.Request(
        target,
        data=body,
        method="PUT",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": content_type,
            "X-Content-SHA256": sha256_hex,
            "User-Agent": USER_AGENT,
        },
    )
    with urllib.request.urlopen(req, timeout=120) as resp:
        payload = json.load(resp)
        if int(payload.get("bytes", -1)) != len(body):
            raise RuntimeError(f"Upload size mismatch for {key}: {payload}")


def load_decks(
    overviews_path: pathlib.Path,
    catalogue_path: pathlib.Path,
    registry_path: pathlib.Path,
    include_presentations: bool,
) -> list[dict[str, Any]]:
    overviews_data = json.loads(overviews_path.read_text(encoding="utf-8"))
    registry_by_sha: dict[str, dict[str, Any]] = {}
    if registry_path.exists():
        reg = json.loads(registry_path.read_text(encoding="utf-8"))
        for asset in reg.get("assets", []):
            if asset.get("format") == "pdf" and SHA256_RE.match(str(asset.get("sha256", ""))):
                registry_by_sha[asset["sha256"]] = asset

    decks: list[dict[str, Any]] = []
    seen_sha: set[str] = set()
    for ov in overviews_data.get("overviews", []):
        pdf_asset = next((a for a in ov.get("assets", []) if a.get("format") == "pdf"), None)
        if not pdf_asset:
            continue
        sha = str(pdf_asset.get("sha256", ""))
        if not SHA256_RE.match(sha) or sha in seen_sha:
            continue
        seen_sha.add(sha)
        reg_asset = registry_by_sha.get(sha)
        pdf_url = reg_asset["url"] if reg_asset else f"{DEFAULT_BASE_URL}/library/assets/{sha}.pdf"
        if pdf_asset.get("url", "").startswith("https://"):
            pdf_url = pdf_asset["url"]
        decks.append({
            "id": ov["id"],
            "title": ov.get("title", ov["id"]),
            "kind": "overview",
            "pdfSha256": sha,
            "bytes": int(pdf_asset["bytes"]) if "bytes" in pdf_asset else (int(reg_asset["bytes"]) if reg_asset else None),
            "pdfUrl": pdf_url,
            "pages": ov.get("pages"),
        })

    if include_presentations and catalogue_path.exists():
        catalogue = json.loads(catalogue_path.read_text(encoding="utf-8"))
        for book in catalogue:
            if book.get("kind") != "presentation":
                continue
            pdf_asset = next((a for a in book.get("assets", []) if a.get("format") == "pdf"), None)
            if not pdf_asset:
                continue
            sha = str(pdf_asset.get("sha256", ""))
            if not SHA256_RE.match(sha) or sha in seen_sha:
                continue
            seen_sha.add(sha)
            reg_asset = registry_by_sha.get(sha)
            pdf_url = pdf_asset.get("url") or (reg_asset["url"] if reg_asset else f"{DEFAULT_BASE_URL}/library/assets/{sha}.pdf")
            decks.append({
                "id": book["id"],
                "title": book.get("title", book["id"]),
                "kind": "presentation",
                "pdfSha256": sha,
                "bytes": int(pdf_asset["bytes"]) if "bytes" in pdf_asset else (int(reg_asset["bytes"]) if reg_asset else None),
                "pdfUrl": pdf_url,
                "pages": book.get("pages"),
            })
    return decks


def load_manifest(path: pathlib.Path) -> dict[str, Any]:
    if not path.exists():
        return {"version": 1, "sheets": [], "items": {}}
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("version") != 1 or not isinstance(data.get("items"), dict):
        raise SystemExit(f"Invalid gallery manifest format in {path}")
    data.setdefault("sheets", [])
    return data


def pack_atlas_sheets(
    items: dict[str, dict[str, Any]],
    tiles_dir: pathlib.Path,
    local_art_dir: pathlib.Path,
    upload: bool,
    upload_url: str,
    ingest_token: str,
    base_url: str,
    clean_old_sheets: bool = True,
) -> list[dict[str, Any]]:
    """Pack all cached 480x270 cover tiles into 8x6 (<=3840x1620) WebP atlas sheets."""
    packable = sorted(
        (sha, entry)
        for sha, entry in items.items()
        if (tiles_dir / f"{sha}.webp").is_file()
    )
    if not packable:
        return []

    local_art_dir.mkdir(parents=True, exist_ok=True)
    new_files: set[str] = set()
    sheets: list[dict[str, Any]] = []

    for sheet_idx in range(0, len(packable), TILES_PER_SHEET):
        batch = packable[sheet_idx : sheet_idx + TILES_PER_SHEET]
        used_rows = (len(batch) + ATLAS_COLS - 1) // ATLAS_COLS
        sheet_w = ATLAS_COLS * TILE_W
        sheet_h = used_rows * TILE_H
        atlas = Image.new("RGB", (sheet_w, sheet_h), VOID_RGB)
        for local_tile, (sha, entry) in enumerate(batch):
            with Image.open(tiles_dir / f"{sha}.webp") as tile_img:
                col = local_tile % ATLAS_COLS
                row = local_tile // ATLAS_COLS
                atlas.paste(tile_img.convert("RGB"), (col * TILE_W, row * TILE_H))
            entry["sheet"] = len(sheets)
            entry["tile"] = local_tile

        atlas_bytes = encode_webp(atlas, quality=80, method=4)
        atlas_sha = hashlib.sha256(atlas_bytes).hexdigest()
        filename = f"atlas-{len(sheets) + 1}-{atlas_sha[:10]}.webp"
        out_path = local_art_dir / filename
        out_path.write_bytes(atlas_bytes)
        new_files.add(filename)

        sheet_meta: dict[str, Any] = {
            "file": f"/library/overview-art/{filename}",
            "cols": ATLAS_COLS,
            "rows": used_rows,
            "tiles": len(batch),
            "bytes": len(atlas_bytes),
            "sha256": atlas_sha,
        }
        if upload:
            r2_key = f"library/gallery/atlas/{atlas_sha}.webp"
            upload_to_r2_ingest(r2_key, atlas_bytes, atlas_sha, "image/webp", upload_url, ingest_token)
            sheet_meta["r2Url"] = f"{base_url.rstrip('/')}/{r2_key}"
        sheets.append(sheet_meta)

    if clean_old_sheets:
        for existing in local_art_dir.glob("atlas-*.webp"):
            if existing.name not in new_files:
                existing.unlink()
    return sheets


def build_client_manifest(full: dict[str, Any]) -> dict[str, Any]:
    """Project only fields needed by the lazy-loaded browser 3D gallery."""
    sheets = [
        {
            "file": s["file"],
            "cols": s["cols"],
            "rows": s["rows"],
            **({"r2Url": s["r2Url"]} if s.get("r2Url") else {}),
        }
        for s in full.get("sheets", [])
    ]
    items: dict[str, dict[str, Any]] = {}
    for sha, entry in full.get("items", {}).items():
        projected: dict[str, Any] = {
            "id": entry["id"],
            "pages": entry["pages"],
            "aspect": entry["aspect"],
            "samplePages": entry["samplePages"],
            "palette": entry["palette"],
        }
        if "sheet" in entry and "tile" in entry:
            projected["sheet"] = entry["sheet"]
            projected["tile"] = entry["tile"]
        if entry.get("heroUrl"):
            projected["heroUrl"] = entry["heroUrl"]
        if entry.get("stripUrl"):
            projected["stripUrl"] = entry["stripUrl"]
        items[sha] = projected
    return {"version": 1, "sheets": sheets, "items": items}


def hydrate_missing_tiles_from_art(
    items: dict[str, dict[str, Any]],
    tiles_dir: pathlib.Path,
    local_art_dir: pathlib.Path,
    existing_sheets: list[dict[str, Any]],
) -> int:
    """Rebuild missing cached 480x270 cover tiles from committed strip/atlas WebPs (zero R2 downloads)."""
    tiles_dir.mkdir(parents=True, exist_ok=True)
    atlas_cache: dict[int, Image.Image] = {}
    hydrated = 0
    try:
        for sha, entry in items.items():
            tile_path = tiles_dir / f"{sha}.webp"
            if tile_path.is_file():
                continue
            strip_path = local_art_dir / "strip" / f"{sha}.webp"
            if strip_path.is_file():
                with Image.open(strip_path) as strip_im:
                    cell = strip_im.convert("RGB").crop((0, 0, STRIP_CELL_W, STRIP_CELL_H))
                    tile = fit_to_canvas(cell, TILE_W, TILE_H)
                    tile_path.write_bytes(encode_webp(tile, quality=80, method=4))
                    hydrated += 1
                continue
            sheet_idx = entry.get("sheet")
            tile_idx = entry.get("tile")
            if (
                isinstance(sheet_idx, int)
                and isinstance(tile_idx, int)
                and 0 <= sheet_idx < len(existing_sheets)
            ):
                sheet = existing_sheets[sheet_idx]
                sheet_name = pathlib.Path(str(sheet.get("file", ""))).name
                sheet_path = local_art_dir / sheet_name
                if sheet_name and sheet_path.is_file():
                    if sheet_idx not in atlas_cache:
                        with Image.open(sheet_path) as atlas_im:
                            atlas_cache[sheet_idx] = atlas_im.convert("RGB").copy()
                    cols = int(sheet.get("cols") or ATLAS_COLS)
                    col = tile_idx % cols
                    row = tile_idx // cols
                    box = (col * TILE_W, row * TILE_H, (col + 1) * TILE_W, (row + 1) * TILE_H)
                    tile = atlas_cache[sheet_idx].crop(box)
                    tile_path.write_bytes(encode_webp(tile, quality=80, method=4))
                    hydrated += 1
    finally:
        for im in atlas_cache.values():
            im.close()
    return hydrated


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--overviews", default=DEFAULT_OVERVIEWS)
    ap.add_argument("--catalogue", default=DEFAULT_CATALOGUE)
    ap.add_argument("--registry", default=DEFAULT_REGISTRY)
    ap.add_argument("--manifest", default=DEFAULT_MANIFEST)
    ap.add_argument("--client-manifest", default=DEFAULT_CLIENT_MANIFEST)
    ap.add_argument("--local-art-dir", default=DEFAULT_LOCAL_ART_DIR)
    ap.add_argument("--cache-dir", default=DEFAULT_CACHE_DIR)
    ap.add_argument("--local-pdf-dir", default="", help="Optional directory containing <sha256>.pdf files")
    ap.add_argument("--export-first-slide-png-dir", default="", help="Optional directory to write <sha256>.png (1280x720) for Slide 1 of newly captured decks")
    ap.add_argument("--base-url", default=DEFAULT_BASE_URL)
    ap.add_argument("--include-presentations", action="store_true")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--ids", default="", help="Comma-separated overview/presentation IDs to capture")
    ap.add_argument("--strip-ids", default="", help="Comma-separated IDs to emit local hero/strip WebPs for")
    ap.add_argument("--emit-local-strips", action="store_true", help="Write hero/<sha>.webp and strip/<sha>.webp locally")
    ap.add_argument("--strips-only", action="store_true", help="Write strip/<sha>.webp locally (q=76) without local hero/<sha>.webp duplicates")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--upload", action="store_true", help="Upload WebPs and manifest to R2 ingest worker")
    ap.add_argument("--upload-url", default=os.getenv("LIBRARY_INGEST_URL", ""))
    return ap.parse_args()


def main() -> int:
    args = parse_args()
    overviews_path = pathlib.Path(args.overviews)
    catalogue_path = pathlib.Path(args.catalogue)
    registry_path = pathlib.Path(args.registry)
    manifest_path = pathlib.Path(args.manifest)
    client_manifest_path = pathlib.Path(args.client_manifest)
    local_art_dir = pathlib.Path(args.local_art_dir)
    cache_dir = pathlib.Path(args.cache_dir)
    tiles_dir = cache_dir / "tiles"
    local_pdf_dir = pathlib.Path(args.local_pdf_dir) if args.local_pdf_dir.strip() else None
    export_png_dir = pathlib.Path(args.export_first_slide_png_dir) if args.export_first_slide_png_dir.strip() else None

    decks = load_decks(overviews_path, catalogue_path, registry_path, args.include_presentations)
    if args.ids.strip():
        wanted = {item.strip() for item in args.ids.split(",") if item.strip()}
        decks = [d for d in decks if d["id"] in wanted]

    strip_filter = {item.strip() for item in args.strip_ids.split(",") if item.strip()}
    manifest = load_manifest(manifest_path)
    items: dict[str, dict[str, Any]] = manifest["items"]

    if not args.dry_run:
        hydrate_missing_tiles_from_art(items, tiles_dir, local_art_dir, manifest.get("sheets", []))

    pending: list[dict[str, Any]] = []
    for deck in decks:
        sha = deck["pdfSha256"]
        existing = items.get(sha)
        hero_file = local_art_dir / "hero" / f"{sha}.webp"
        strip_file = local_art_dir / "strip" / f"{sha}.webp"
        if existing and args.strips_only:
            if str(existing.get("heroUrl", "")).startswith("/library/") and not hero_file.is_file():
                existing.pop("heroUrl", None)
            if strip_file.is_file():
                existing["stripUrl"] = f"/library/overview-art/strip/{sha}.webp"
        has_tile = (tiles_dir / f"{sha}.webp").is_file() or (
            args.dry_run and existing is not None and (strip_file.is_file() or "sheet" in existing)
        )
        needs_hero = args.emit_local_strips or (deck["id"] in strip_filter)
        needs_strip = needs_hero or args.strips_only
        has_local_assets = (not needs_strip or strip_file.is_file()) and (not needs_hero or hero_file.is_file())
        if not args.force and existing and has_tile and has_local_assets:
            if not args.upload or str(existing.get("heroUrl", "")).startswith("https://"):
                continue
        pending.append(deck)

    if args.limit and args.limit > 0:
        pending = pending[: args.limit]

    total_mb = round(sum((d.get("bytes") or 0) for d in pending) / (1024 * 1024), 1)
    print(
        json.dumps(
            {
                "event": "overview_gallery_plan",
                "total_decks": len(decks),
                "include_presentations": args.include_presentations,
                "already_captured": len(decks) - len(pending),
                "pending": len(pending),
                "pending_pdf_mb": total_mb,
                "dry_run": args.dry_run,
                "emit_local_strips": args.emit_local_strips,
                "strips_only": args.strips_only,
                "strip_ids_count": len(strip_filter),
                "upload": args.upload,
            },
            indent=2,
        ),
        flush=True,
    )

    if args.dry_run:
        return 0

    ingest_token = (os.getenv("LIBRARY_INGEST_TOKEN") or "").strip()
    if args.upload and (not args.upload_url or not ingest_token):
        raise SystemExit("--upload requires --upload-url (or LIBRARY_INGEST_URL) and LIBRARY_INGEST_TOKEN.")

    tiles_dir.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    errors: dict[str, str] = {}
    completed = 0

    def work(deck: dict[str, Any]) -> tuple[str, dict[str, Any] | None, str | None]:
        sha = deck["pdfSha256"]
        try:
            pdf_bytes = fetch_pdf_bytes(deck, local_pdf_dir)
            num_pages, aspect, sample_pages, slides = render_pdf_slides(pdf_bytes, max_samples=6)
            hero_img = fit_to_canvas(slides[0], HERO_W, HERO_H)
            tile_img = fit_to_canvas(slides[0], TILE_W, TILE_H)
            strip_img = build_chapter_strip(slides)
            palette = extract_palette(hero_img)

            hero_bytes = encode_webp(hero_img, quality=82, method=4)
            tile_bytes = encode_webp(tile_img, quality=80, method=4)
            strip_quality = 76 if args.strips_only else 80
            strip_bytes = encode_webp(strip_img, quality=strip_quality, method=4)

            hero_sha = hashlib.sha256(hero_bytes).hexdigest()
            strip_sha = hashlib.sha256(strip_bytes).hexdigest()

            (tiles_dir / f"{sha}.webp").write_bytes(tile_bytes)

            if export_png_dir:
                export_png_dir.mkdir(parents=True, exist_ok=True)
                hero_img.save(export_png_dir / f"{sha}.png", format="PNG")

            emit_hero = args.emit_local_strips or (deck["id"] in strip_filter)
            emit_strip = emit_hero or args.strips_only
            hero_url = ""
            strip_url = ""
            if emit_hero:
                hero_dir = local_art_dir / "hero"
                hero_dir.mkdir(parents=True, exist_ok=True)
                (hero_dir / f"{sha}.webp").write_bytes(hero_bytes)
                hero_url = f"/library/overview-art/hero/{sha}.webp"
            if emit_strip:
                strip_dir = local_art_dir / "strip"
                strip_dir.mkdir(parents=True, exist_ok=True)
                (strip_dir / f"{sha}.webp").write_bytes(strip_bytes)
                strip_url = f"/library/overview-art/strip/{sha}.webp"

            if args.upload:
                hero_key = f"library/gallery/hero/{sha}.webp"
                strip_key = f"library/gallery/strip/{sha}.webp"
                upload_to_r2_ingest(hero_key, hero_bytes, hero_sha, "image/webp", args.upload_url, ingest_token)
                upload_to_r2_ingest(strip_key, strip_bytes, strip_sha, "image/webp", args.upload_url, ingest_token)
                hero_url = f"{args.base_url.rstrip('/')}/{hero_key}"
                strip_url = f"{args.base_url.rstrip('/')}/{strip_key}"

            entry: dict[str, Any] = {
                "id": deck["id"],
                "kind": deck["kind"],
                "pdfSha256": sha,
                "pages": num_pages,
                "aspect": aspect,
                "samplePages": sample_pages,
                "palette": palette,
                "heroSha256": hero_sha,
                "heroBytes": len(hero_bytes),
                "stripSha256": strip_sha,
                "stripBytes": len(strip_bytes),
                "tileBytes": len(tile_bytes),
                "capturedAt": dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z"),
            }
            if hero_url:
                entry["heroUrl"] = hero_url
            if strip_url:
                entry["stripUrl"] = strip_url
            return sha, entry, None
        except Exception as exc:  # noqa: BLE001
            return sha, None, f"{deck['id']}: {type(exc).__name__}: {exc}"

    if pending:
        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.concurrency)) as pool:
            futures = [pool.submit(work, deck) for deck in pending]
            for fut in concurrent.futures.as_completed(futures):
                sha, entry, err = fut.result()
                with lock:
                    if err:
                        errors[sha] = err
                        print(f"[error] {err}", file=sys.stderr, flush=True)
                    elif entry:
                        items[sha] = entry
                        completed += 1
                        if completed == 1 or completed % 20 == 0 or completed == len(pending):
                            print(
                                f"[captured {completed}/{len(pending)}] {entry['id']} "
                                f"({entry['pages']}p, samples={entry['samplePages']}, "
                                f"palette={entry['palette']}, strip={entry['stripBytes']//1024}KB)",
                                flush=True,
                            )
                        if completed % 40 == 0:
                            manifest["updatedAt"] = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
                            save_json_atomic(manifest_path, manifest, compact=False)

    sheets = pack_atlas_sheets(
        items=items,
        tiles_dir=tiles_dir,
        local_art_dir=local_art_dir,
        upload=args.upload,
        upload_url=args.upload_url,
        ingest_token=ingest_token,
        base_url=args.base_url,
    )
    manifest["sheets"] = sheets
    manifest["updatedAt"] = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    save_json_atomic(manifest_path, manifest, compact=False)
    client_data = build_client_manifest(manifest)
    save_json_atomic(client_manifest_path, client_data, compact=True)

    if args.upload:
        manifest_bytes = json.dumps(client_data, ensure_ascii=False, separators=(",", ":"), sort_keys=True).encode("utf-8") + b"\n"
        manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
        upload_to_r2_ingest(
            "library/gallery/manifest-latest.json",
            manifest_bytes,
            manifest_sha,
            "application/json",
            args.upload_url,
            ingest_token,
        )

    if errors:
        print(f"Finished with {completed} captured, {len(errors)} failed.", file=sys.stderr)
        return 1

    print(
        f"Capture complete: {completed} newly captured, {len(items)} total in manifest, "
        f"{len(sheets)} atlas sheet(s)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
