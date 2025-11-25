import { mkdir } from "node:fs/promises";
import path from "node:path";

import sharp from "sharp";

import {
  type LayoutAsset,
  type LayoutSegment,
  type LayoutSegmentType,
  type ParsedPageLayout,
} from "./types";
import { cropSegment } from "./cropUtils";

const ASSET_TYPES = new Set<LayoutSegmentType>([
  "figure",
  "image",
  "table",
  "equation",
]);

const toPosix = (value: string): string => value.split(path.sep).join("/");

const formatPageIndex = (pageIndex: number): string =>
  String(pageIndex + 1).padStart(4, "0");

const formatSegmentOrder = (order: number): string =>
  String(order + 1).padStart(3, "0");

const createAssetFileName = (pageIndex: number, order: number): string =>
  `segment-${formatSegmentOrder(order)}.png`;

export interface GenerateSegmentAssetsOptions {
  jobDir: string;
  pageIndex: number;
  pageImagePath: string;
  layout: ParsedPageLayout;
}

export interface GenerateSegmentAssetsResult {
  layout: ParsedPageLayout;
  assets: LayoutAsset[];
}

const ensurePageDirectory = async (
  jobDir: string,
  pageIndex: number,
): Promise<string> => {
  const baseDir = path.join(jobDir, "assets", `page-${formatPageIndex(pageIndex)}`);
  await mkdir(baseDir, { recursive: true });
  return baseDir;
};

const assignAssetToSegment = (
  segment: LayoutSegment,
  asset: LayoutAsset,
): LayoutSegment => ({
  ...segment,
  asset,
});

export const generateSegmentAssets = async (
  options: GenerateSegmentAssetsOptions,
): Promise<GenerateSegmentAssetsResult> => {
  const { jobDir, pageIndex, pageImagePath, layout } = options;
  const segments = layout.segments;

  if (segments.length === 0) {
    return { layout, assets: [] };
  }

  const metadata = await sharp(pageImagePath).metadata();
  const pageWidth = metadata.width;
  const pageHeight = metadata.height;

  if (!pageWidth || !pageHeight) {
    return { layout, assets: [] };
  }

  const pageDir = await ensurePageDirectory(jobDir, pageIndex);
  const updatedSegments: LayoutSegment[] = [];
  const createdAssets: LayoutAsset[] = [];

  for (const segment of segments) {
    if (segment.asset) {
      updatedSegments.push(segment);
      continue;
    }

    if (!ASSET_TYPES.has(segment.type) || !segment.bbox) {
      updatedSegments.push(segment);
      continue;
    }

    const fileName = createAssetFileName(pageIndex, segment.order);
    const absolutePath = path.join(pageDir, fileName);

    const cropResult = await cropSegment(pageImagePath, segment.bbox, absolutePath);
    if (!cropResult) {
      updatedSegments.push(segment);
      continue;
    }

    const asset: LayoutAsset = {
      id: `${formatPageIndex(pageIndex)}-${formatSegmentOrder(segment.order)}`,
      type: "image",
      fileName,
      absolutePath,
      relativePath: toPosix(path.relative(jobDir, absolutePath)),
      width: cropResult.width,
      height: cropResult.height,
      pageIndex,
      segmentOrder: segment.order,
    };

    createdAssets.push(asset);
    updatedSegments.push(assignAssetToSegment(segment, asset));
  }

  const meta = { ...(layout.meta ?? {}) };
  if (meta.pageWidthPx === undefined) {
    meta.pageWidthPx = pageWidth;
  }
  if (meta.pageHeightPx === undefined) {
    meta.pageHeightPx = pageHeight;
  }

  return {
    layout: {
      ...layout,
      segments: updatedSegments,
      meta,
    },
    assets: createdAssets,
  };
};


