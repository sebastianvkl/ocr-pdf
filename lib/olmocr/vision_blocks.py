#!/usr/bin/env python3
"""
Invoke a DeepInfra-hosted vision model to identify text/image blocks per page,
crop detected figures, and emit a JSONL block manifest consumable by the
Next.js pipeline.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import sys
import time
import uuid
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple, TypedDict

try:
    from PIL import Image
except ImportError as exc:  # pragma: no cover - validated via runtime
    raise RuntimeError(
        "Pillow is required for vision block extraction. Install with `pip install Pillow`."
    ) from exc


DEFAULT_MODEL = "Qwen/Qwen2.5-VL-32B-Instruct"
DEFAULT_MAX_BLOCKS = 12
PROMPT_IMAGE_MAX_WIDTH = 1400
MIN_IMAGE_DIMENSION = 32
MIN_IMAGE_AREA_RATIO = 0.004
MAX_IMAGE_AREA_RATIO = 0.55


class Block(TypedDict, total=False):
    page: int
    bbox: Tuple[float, float, float, float]
    type: str
    id: str
    text: Optional[str]
    image_path: Optional[str]
    confidence: Optional[float]


class PageEntry(TypedDict):
    page_index: int
    image_path: str


class Manifest(TypedDict):
    pages: List[PageEntry]


@dataclass
class VisionArgs:
    workspace: Path
    page_manifest: Path
    output_path: Path
    images_dir: Path
    server: str
    api_key: str
    model: str
    temperature: float
    max_blocks: int
    max_retries: int
    verbose: bool


def parse_args(argv: Iterable[str] | None = None) -> VisionArgs:
    parser = argparse.ArgumentParser(description="Detect document blocks via a vision model.")
    parser.add_argument("--workspace", required=True, help="Path to the job workspace directory.")
    parser.add_argument(
        "--page-manifest",
        required=True,
        help="JSON file describing page indices and absolute page image paths.",
    )
    parser.add_argument(
        "--output",
        help="Destination JSONL file for detected blocks. Defaults to workspace/vision/blocks.jsonl.",
    )
    parser.add_argument(
        "--images-dir",
        help="Directory (relative or absolute) where figure crops will be written. "
        "Defaults to workspace/vision/images.",
    )
    parser.add_argument("--server", required=True, help="DeepInfra/OpenAI-compatible base URL.")
    parser.add_argument("--api-key", required=True, help="API key for the vision endpoint.")
    parser.add_argument(
        "--model",
        default=os.environ.get("VISION_MODEL", DEFAULT_MODEL),
        help=f"Vision model identifier (default: {DEFAULT_MODEL}).",
    )
    parser.add_argument(
        "--temperature",
        type=float,
        default=0.0,
        help="Sampling temperature supplied to the model (default: 0.0).",
    )
    parser.add_argument(
        "--max-blocks",
        type=int,
        default=DEFAULT_MAX_BLOCKS,
        help=f"Maximum number of blocks per page (default: {DEFAULT_MAX_BLOCKS}).",
    )
    parser.add_argument(
        "--max-retries",
        type=int,
        default=3,
        help="Maximum number of retries per page when the API call fails (default: 3).",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable verbose logging to stderr.",
    )

    args = parser.parse_args(argv)

    workspace = Path(args.workspace).expanduser().resolve()
    output_path = (
        Path(args.output).expanduser().resolve()
        if args.output
        else workspace / "vision" / "blocks.jsonl"
    )
    images_dir = (
        Path(args.images_dir).expanduser().resolve()
        if args.images_dir
        else workspace / "vision" / "images"
    )

    return VisionArgs(
        workspace=workspace,
        page_manifest=Path(args.page_manifest).expanduser().resolve(),
        output_path=output_path,
        images_dir=images_dir,
        server=args.server.rstrip("/"),
        api_key=args.api_key,
        model=args.model,
        temperature=max(0.0, min(args.temperature, 1.0)),
        max_blocks=max(1, args.max_blocks),
        max_retries=max(1, args.max_retries),
        verbose=bool(args.verbose),
    )


def load_manifest(path: Path) -> Manifest:
    try:
        with path.open("r", encoding="utf-8") as handle:
            data = json.load(handle)
    except FileNotFoundError as exc:  # pragma: no cover - runtime guard
        raise RuntimeError(f"Page manifest not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Page manifest is not valid JSON: {path}") from exc

    pages = data.get("pages")
    if not isinstance(pages, list) or not pages:
        raise RuntimeError("Page manifest must include a non-empty 'pages' array.")

    normalized_pages: List[PageEntry] = []
    for entry in pages:
        if not isinstance(entry, dict):
            continue
        page_index = entry.get("page_index")
        image_path = entry.get("image_path")
        if not isinstance(page_index, int) or page_index < 0:
            continue
        if not isinstance(image_path, str) or not image_path.strip():
            continue
        normalized_pages.append(PageEntry(page_index=page_index, image_path=image_path.strip()))

    if not normalized_pages:
        raise RuntimeError("Page manifest did not contain any usable entries.")

    return Manifest(pages=normalized_pages)


def encode_image_for_prompt(image: Image.Image) -> str:
    prompt_image = image
    if image.width > PROMPT_IMAGE_MAX_WIDTH:
        scale = PROMPT_IMAGE_MAX_WIDTH / float(image.width)
        new_height = max(1, int(image.height * scale))
        prompt_image = image.resize((PROMPT_IMAGE_MAX_WIDTH, new_height))

    buffer = io.BytesIO()
    prompt_image.save(buffer, format="JPEG", quality=85, optimize=True)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def build_payload(args: VisionArgs, image_b64: str, width: int, height: int) -> Dict[str, Any]:
    schema = {
        "name": "page_blocks",
        "schema": {
            "type": "object",
            "properties": {
                "blocks": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": {"type": "string"},
                            "type": {"type": "string", "enum": ["text", "image"]},
                            "bbox": {
                                "type": "array",
                                "items": {"type": "number"},
                                "minItems": 4,
                                "maxItems": 4,
                            },
                            "text": {"type": ["string", "null"]},
                            "confidence": {"type": ["number", "null"]},
                        },
                        "required": ["type", "bbox"],
                        "additionalProperties": False,
                    },
                }
            },
            "required": ["blocks"],
            "additionalProperties": False,
        },
    }

    system_prompt = (
        "You are a meticulous document layout analyzer. "
        "Identify the reading-order blocks on the page image. "
        "Use 'image' for photos, illustrations, diagrams, or figures. "
        "Use 'text' for contiguous text regions that span multiple lines. "
        "Return normalized bounding boxes (values between 0 and 1) relative to the original page width/height. "
        "Limit the result to the most important blocks (max 12). "
        "Provide a short caption or summary in the 'text' field when possible."
    )

    user_prompt = (
        "The attached page image has an original resolution of "
        f"{width}x{height} pixels. "
        "Return the blocks ordered from top to bottom."
    )

    return {
        "model": args.model,
        "temperature": args.temperature,
        "max_tokens": 1200,
        "response_format": {"type": "json_schema", "json_schema": schema},
        "messages": [
            {"role": "system", "content": [{"type": "text", "text": system_prompt}]},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"}},
                ],
            },
        ],
    }


def request_blocks(args: VisionArgs, payload: Dict[str, Any]) -> Dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    url = f"{args.server}/chat/completions"
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Authorization": f"Bearer {args.api_key}",
            "Content-Type": "application/json",
        },
    )

    with urllib.request.urlopen(req, timeout=180) as response:
        body = response.read().decode("utf-8")
        return json.loads(body)


def extract_model_json(response: Dict[str, Any]) -> Dict[str, Any]:
    choices = response.get("choices") or []
    if not choices:
        raise RuntimeError("Vision response did not include choices.")
    message = choices[0].get("message") or {}
    content = message.get("content")

    if isinstance(content, list):
        text_parts: List[str] = []
        for item in content:
            if isinstance(item, dict) and item.get("type") == "text":
                text_parts.append(str(item.get("text", "")))
        content_text = "".join(text_parts).strip()
    elif isinstance(content, str):
        content_text = content.strip()
    else:
        content_text = ""

    if not content_text:
        raise RuntimeError("Vision response did not include textual content.")

    return json.loads(content_text)


def clamp(value: float, min_value: float, max_value: float) -> float:
    if value < min_value:
        return min_value
    if value > max_value:
        return max_value
    return value


def normalized_to_pixels(
    bbox: List[float],
    width: int,
    height: int,
) -> Optional[Tuple[float, float, float, float]]:
    if len(bbox) < 4:
        return None

    left = clamp(float(bbox[0]), 0.0, 1.0) * width
    top = clamp(float(bbox[1]), 0.0, 1.0) * height
    right = clamp(float(bbox[2]), 0.0, 1.0) * width
    bottom = clamp(float(bbox[3]), 0.0, 1.0) * height

    if right - left < 1 or bottom - top < 1:
        return None

    return (left, top, right, bottom)


def save_image_crop(
    image: Image.Image,
    bbox: Tuple[float, float, float, float],
    page_index: int,
    block_index: int,
    images_dir: Path,
    workspace: Path,
) -> Optional[str]:
    left, top, right, bottom = bbox
    crop = image.crop(
        (
            int(round(left)),
            int(round(top)),
            int(round(right)),
            int(round(bottom)),
        )
    )
    if crop.width < MIN_IMAGE_DIMENSION or crop.height < MIN_IMAGE_DIMENSION:
        return None

    area = crop.width * crop.height
    page_area = max(1, image.width * image.height)
    ratio = area / page_area
    if ratio < MIN_IMAGE_AREA_RATIO or ratio > MAX_IMAGE_AREA_RATIO:
        return None

    page_dir = images_dir / f"page-{page_index + 1:04d}"
    page_dir.mkdir(parents=True, exist_ok=True)
    file_name = f"block-{block_index + 1:03d}.png"
    destination = page_dir / file_name
    crop.save(destination, format="PNG")

    try:
        relative = destination.relative_to(workspace)
        return relative.as_posix()
    except ValueError:
        return destination.as_posix()


def process_page(
    args: VisionArgs,
    entry: PageEntry,
) -> Optional[Dict[str, Any]]:
    image_path = Path(entry["image_path"]).expanduser().resolve()
    if not image_path.is_file():
        print(f"vision: warning: page image missing: {image_path}", file=sys.stderr)
        return None

    try:
        image = Image.open(image_path).convert("RGB")
    except Exception as exc:  # pragma: no cover - depends on external files
        print(f"vision: warning: failed to open {image_path}: {exc}", file=sys.stderr)
        return None

    encoded_image = encode_image_for_prompt(image)
    payload = build_payload(args, encoded_image, image.width, image.height)

    last_error: Optional[Exception] = None
    response_json: Optional[Dict[str, Any]] = None
    for attempt in range(args.max_retries):
        try:
            response = request_blocks(args, payload)
            response_json = extract_model_json(response)
            break
        except (
            urllib.error.URLError,
            urllib.error.HTTPError,
            RuntimeError,
            json.JSONDecodeError,
        ) as exc:
            last_error = exc
            wait_time = 2 * (attempt + 1)
            print(
                f"vision: warning: attempt {attempt + 1} failed for page {entry['page_index']}: {exc}. "
                f"Retrying in {wait_time}s...",
                file=sys.stderr,
            )
            time.sleep(wait_time)

    if response_json is None:
        if last_error:
            print(
                f"vision: warning: giving up on page {entry['page_index']} after {args.max_retries} attempts: {last_error}",
                file=sys.stderr,
            )
        return None

    raw_blocks = response_json.get("blocks") or []
    if not isinstance(raw_blocks, list) or len(raw_blocks) == 0:
        return None

    blocks: List[Block] = []
    image_blocks = 0
    for block_index, raw_block in enumerate(raw_blocks[: args.max_blocks]):
        block_type = str(raw_block.get("type", "")).strip().lower()
        if block_type not in {"text", "image"}:
            continue

        bbox = normalized_to_pixels(raw_block.get("bbox") or [], image.width, image.height)
        if not bbox:
            continue

        text_value = raw_block.get("text")
        text = text_value.strip() if isinstance(text_value, str) else None

        block_id = (
            str(raw_block.get("id")).strip()
            if raw_block.get("id")
            else f"page-{entry['page_index']}-block-{uuid.uuid4().hex[:8]}"
        )

        block: Block = {
            "page": entry["page_index"],
            "id": block_id,
            "type": block_type,
            "bbox": bbox,
            "text": text,
            "image_path": None,
        }

        confidence = raw_block.get("confidence")
        if isinstance(confidence, (int, float)):
            block["confidence"] = float(confidence)

        if block_type == "image":
            relative_path = save_image_crop(
                image=image,
                bbox=bbox,
                page_index=entry["page_index"],
                block_index=image_blocks,
                images_dir=args.images_dir,
                workspace=args.workspace,
            )
            if not relative_path:
                continue
            block["image_path"] = relative_path
            image_blocks += 1

        blocks.append(block)

    if not blocks:
        return None

    result = {
        "page": entry["page_index"],
        "width": image.width,
        "height": image.height,
        "source_image": str(image_path),
        "blocks": blocks,
    }
    return result


def main(argv: Iterable[str] | None = None) -> int:
    args = parse_args(argv)
    manifest = load_manifest(args.page_manifest)
    args.output_path.parent.mkdir(parents=True, exist_ok=True)
    args.images_dir.mkdir(parents=True, exist_ok=True)

    processed_pages = 0
    kept_blocks = 0
    kept_images = 0

    with args.output_path.open("w", encoding="utf-8") as writer:
        for entry in manifest["pages"]:
            result = process_page(args, entry)
            if not result:
                continue
            writer.write(json.dumps(result))
            writer.write("\n")
            processed_pages += 1
            page_blocks = result.get("blocks") or []
            kept_blocks += len(page_blocks)
            kept_images += sum(1 for block in page_blocks if block.get("type") == "image")
            if args.verbose:
                print(
                    f"vision: page {entry['page_index']} -> {len(page_blocks)} block(s) "
                    f"({kept_images} image(s) so far)",
                    file=sys.stderr,
                )

    print(
        f"vision: processed {processed_pages} page(s); kept {kept_blocks} block(s) "
        f"including {kept_images} cropped figure(s).",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())


