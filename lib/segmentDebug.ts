import sharp from "sharp";

import type { ParsedPageLayout } from "./types";

interface DebugOverlayOptions {
  pageImagePath: string;
  layout: ParsedPageLayout;
  outPath: string;
}

const SOURCE_COLORS: Record<string, string> = {
  layout: "#00ff88",
  placeholder: "#ffd400",
  detector: "#ff4d4d",
};

const toSvgRect = (
  bbox: { left: number; top: number; width: number; height: number },
  color: string,
) => {
  return `<rect x="${bbox.left}" y="${bbox.top}" width="${bbox.width}" height="${bbox.height}" fill="none" stroke="${color}" stroke-width="4"/>`;
};

/**
 * Render a debug overlay showing all segment bounding boxes on top of the source page image.
 * This helper is not wired into the API but can be invoked manually when debugging crops.
 */
export const renderLayoutDebugOverlay = async (
  options: DebugOverlayOptions,
): Promise<void> => {
  const { pageImagePath, layout, outPath } = options;
  const metadata = await sharp(pageImagePath).metadata();
  if (!metadata.width || !metadata.height) {
    throw new Error(`Unable to read dimensions for ${pageImagePath}`);
  }

  const svgRects: string[] = [];
  for (const segment of layout.segments) {
    if (!segment.bbox) continue;
    const color = SOURCE_COLORS[segment.source ?? "layout"] ?? "#00ffff";
    svgRects.push(
      toSvgRect(
        {
          left: Math.round(segment.bbox.left * metadata.width),
          top: Math.round(segment.bbox.top * metadata.height),
          width: Math.round(
            (segment.bbox.right - segment.bbox.left) * metadata.width,
          ),
          height: Math.round(
            (segment.bbox.bottom - segment.bbox.top) * metadata.height,
          ),
        },
        color,
      ),
    );
  }

  const svg = Buffer.from(
    `<svg width="${metadata.width}" height="${metadata.height}" viewBox="0 0 ${metadata.width} ${metadata.height}" xmlns="http://www.w3.org/2000/svg">${svgRects.join(
      "",
    )}</svg>`,
  );

  await sharp(pageImagePath)
    .composite([{ input: svg, left: 0, top: 0 }])
    .png()
    .toFile(outPath);
};


