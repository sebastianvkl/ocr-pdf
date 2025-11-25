#!/usr/bin/env python3
"""
Generate real PNG crops for `page_<x>_<y>_<w>_<h>.png` placeholders emitted by olmOCR.

Usage:
    python crop_figures.py --pdf input.pdf \
        --jsonl /tmp/workspace/results/output_x.jsonl \
        --markdown /tmp/job/input.md \
        --assets-dir /tmp/job/assets \
        --target-longest 1600
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import sys
from pathlib import Path
from typing import Dict, Iterable, List, Tuple

from PIL import Image

try:
    from olmocr.data.renderpdf import render_pdf_to_base64png
except ImportError as exc:  # pragma: no cover - executed only when script misconfigured
    raise RuntimeError(
        "Unable to import olmocr.data.renderpdf. Ensure the olmocr package is installed in this environment."
    ) from exc


IMAGE_NAME_RE = re.compile(r"page_(\d+)_(\d+)_(\d+)_(\d+)\.png", re.IGNORECASE)
MARKDOWN_IMAGE_RE = re.compile(
    r"!\[[^\]]*]\(\s*(page_\d+_\d+_\d+_\d+\.png)\s*(?:['\"][^'\"]*['\"])?\s*\)", re.IGNORECASE
)


def parse_args(argv: Iterable[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Crop olmOCR figure placeholders into real PNGs.")
    parser.add_argument("--pdf", required=True, help="Absolute path to the original PDF.")
    parser.add_argument(
        "--jsonl",
        required=True,
        help="Path to the pipeline JSONL file under workspace/results (output_*.jsonl).",
    )
    parser.add_argument(
        "--markdown",
        required=True,
        help="Path to the pipeline Markdown file (e.g. jobDir/input.md) that will be rewritten.",
    )
    parser.add_argument(
        "--assets-dir",
        required=True,
        help="Directory where cropped PNGs should be written (e.g. jobDir/assets).",
    )
    parser.add_argument(
        "--target-longest",
        type=int,
        default=1600,
        help="Pixel dimension supplied to the pipeline (OLMOCR_TARGET_LONGEST_IMAGE_DIM).",
    )
    parser.add_argument(
        "--assets-prefix",
        default="assets",
        help="Relative path prefix used inside Markdown links. Defaults to 'assets'.",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print extra debugging information.",
    )
    return parser.parse_args(argv)


def load_markdown(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def extract_placeholders(markdown: str) -> List[str]:
    return list({match.group(1) for match in MARKDOWN_IMAGE_RE.finditer(markdown)})


def parse_pdf_page_spans(attributes: Dict) -> List[Tuple[int, int, int]]:
    spans = attributes.get("pdf_page_numbers") or []
    normalized: List[Tuple[int, int, int]] = []
    for entry in spans:
        if not isinstance(entry, (list, tuple)) or len(entry) < 3:
            continue
        try:
            start, end, page = int(entry[0]), int(entry[1]), int(entry[2])
            normalized.append((start, end, page))
        except (TypeError, ValueError):
            continue
    return normalized


def build_placeholder_page_map(
    jsonl_path: Path, placeholders: List[str], verbose: bool = False
) -> Dict[str, int]:
    """Return mapping from placeholder filename to 1-based page number."""
    pending = set(placeholders)
    mapping: Dict[str, int] = {}
    if not pending:
        return mapping

    with jsonl_path.open("r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                doc = json.loads(line)
            except json.JSONDecodeError:
                continue

            text = doc.get("text", "")
            attributes = doc.get("attributes") or {}
            spans = parse_pdf_page_spans(attributes)
            if not text or not spans:
                continue

            for match in MARKDOWN_IMAGE_RE.finditer(text):
                filename = match.group(1)
                if filename not in pending:
                    continue

                char_index = match.start()
                page_number = None
                for start, end, page in spans:
                    if start <= char_index < end:
                        page_number = page
                        break

                if page_number is None and len(spans) == 1:
                    page_number = spans[0][2]

                if page_number is not None:
                    mapping[filename] = int(page_number)
                    pending.discard(filename)
                    if verbose:
                        print(
                            f"cropper: mapped {filename} -> page {page_number}",
                            file=sys.stderr,
                        )

            if not pending:
                break

    return mapping


def decode_page_image(base64_png: str) -> Image.Image:
    data = base64.b64decode(base64_png)
    image = Image.open(io.BytesIO(data))
    return image.convert("RGB")


def render_page_image(
    pdf_path: Path, page_number: int, target_longest: int, cache: Dict[int, Image.Image]
) -> Image.Image:
    if page_number not in cache:
        base64_png = render_pdf_to_base64png(
            str(pdf_path),
            page_number,
            target_longest_image_dim=target_longest,
        )
        cache[page_number] = decode_page_image(base64_png)
    return cache[page_number]


def parse_coordinates(filename: str) -> Tuple[int, int, int, int] | None:
    match = IMAGE_NAME_RE.match(filename)
    if not match:
        return None
    try:
        x, y, width, height = (int(part) for part in match.groups())
    except ValueError:
        return None
    return x, y, width, height


def convert_placeholder_bbox(
    x: int,
    y_from_bottom: int,
    width: int,
    height: int,
    image_height: int,
) -> Tuple[float, float, float, float]:
    top = image_height - (y_from_bottom + height)
    left = x
    right = left + width
    bottom = top + height
    return left, top, right, bottom


def clamp_bbox(
    left: float,
    top: float,
    right: float,
    bottom: float,
    image: Image.Image,
) -> Tuple[int, int, int, int]:
    img_width, img_height = image.size
    clamped_left = max(0, min(int(round(left)), img_width))
    clamped_top = max(0, min(int(round(top)), img_height))
    clamped_right = max(clamped_left, min(int(round(right)), img_width))
    clamped_bottom = max(clamped_top, min(int(round(bottom)), img_height))
    return clamped_left, clamped_top, clamped_right, clamped_bottom


def crop_figures(
    pdf_path: Path,
    markdown_path: Path,
    markdown_text: str,
    placeholder_pages: Dict[str, int],
    assets_dir: Path,
    target_longest: int,
    assets_prefix: str,
) -> Tuple[str, Dict[str, int]]:
    assets_dir.mkdir(parents=True, exist_ok=True)

    page_cache: Dict[int, Image.Image] = {}
    generated: Dict[str, int] = {}
    failures: Dict[str, str] = {}

    for placeholder, page_number in placeholder_pages.items():
        coords = parse_coordinates(placeholder)
        if coords is None:
            failures[placeholder] = "invalid-coordinates"
            continue
        x, y, width, height = coords
        if width <= 0 or height <= 0:
            failures[placeholder] = "zero-dimension"
            continue

        try:
            page_image = render_page_image(pdf_path, page_number, target_longest, page_cache)
        except Exception as exc:  # pragma: no cover - relies on external binaries
            failures[placeholder] = f"render-error:{exc}"
            continue

        left_f, top_f, right_f, bottom_f = convert_placeholder_bbox(
            x,
            y,
            width,
            height,
            page_image.height,
        )
        left, upper, right, lower = clamp_bbox(left_f, top_f, right_f, bottom_f, page_image)
        if right - left == 0 or lower - upper == 0:
            failures[placeholder] = "clamped-empty"
            continue

        try:
            crop = page_image.crop((left, upper, right, lower))
            destination = assets_dir / placeholder
            crop.save(destination)
            generated[placeholder] = page_number
        except Exception as exc:  # pragma: no cover
            failures[placeholder] = f"save-error:{exc}"

    if generated:
        for placeholder in generated:
            rel_path = Path(assets_prefix) / placeholder
            markdown_text = markdown_text.replace(f"({placeholder})", f"({rel_path.as_posix()})")

    report = {
        "generated": len(generated),
        "placeholders": len(placeholder_pages),
        "failures": len(failures),
    }
    print(
        "cropper: "
        + ", ".join(f"{key}={value}" for key, value in report.items()),
        file=sys.stderr,
    )
    if failures:
        for placeholder, reason in failures.items():
            print(f"cropper: warning: skipped {placeholder} ({reason})", file=sys.stderr)

    return markdown_text, generated


def main(argv: Iterable[str] | None = None) -> int:
    args = parse_args(argv)
    pdf_path = Path(args.pdf).expanduser().resolve()
    jsonl_path = Path(args.jsonl).expanduser().resolve()
    markdown_path = Path(args.markdown).expanduser().resolve()
    assets_dir = Path(args.assets_dir).expanduser().resolve()

    markdown = load_markdown(markdown_path)
    placeholders = extract_placeholders(markdown)

    if not placeholders:
        print("cropper: no figure placeholders found in markdown.", file=sys.stderr)
        return 0

    placeholder_pages = build_placeholder_page_map(jsonl_path, placeholders, verbose=args.verbose)
    if not placeholder_pages:
        print(
            "cropper: no placeholders could be mapped to pages; skipping cropping.",
            file=sys.stderr,
        )
        return 0

    rewritten_markdown, generated = crop_figures(
        pdf_path=pdf_path,
        markdown_path=markdown_path,
        markdown_text=markdown,
        placeholder_pages=placeholder_pages,
        assets_dir=assets_dir,
        target_longest=args.target_longest,
        assets_prefix=args.assets_prefix,
    )

    if rewritten_markdown != markdown:
        markdown_path.write_text(rewritten_markdown, encoding="utf-8")

    if generated:
        print(
            f"cropper: generated {len(generated)} figure crops covering {len({page for page in generated.values()})} page(s).",
            file=sys.stderr,
        )
    else:
        print("cropper: no crops were generated.", file=sys.stderr)

    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())

