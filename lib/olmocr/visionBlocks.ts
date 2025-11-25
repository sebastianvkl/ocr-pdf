import { copyFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import sharp from "sharp";

import type { LayoutAsset, LayoutSegment, NormalizedBBox } from "@/lib/types";

interface VisionBlock {
  page: number;
  id: string;
  type: "text" | "image";
  bbox: [number, number, number, number];
  text?: string | null;
  image_path?: string | null;
  confidence?: number | null;
}

interface VisionPageBlocks {
  page: number;
  width: number;
  height: number;
  blocks: VisionBlock[];
}

export const loadVisionPages = async (
  blocksPath: string,
): Promise<VisionPageBlocks[]> => {
  let raw: string;
  try {
    raw = await readFile(blocksPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      try {
        return JSON.parse(line) as VisionPageBlocks;
      } catch {
        return null;
      }
    })
    .filter((entry): entry is VisionPageBlocks => Boolean(entry && entry.page >= 0));
};

const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
};

const convertPixelBBox = (
  bbox: [number, number, number, number],
  pageWidth: number,
  pageHeight: number,
): NormalizedBBox | undefined => {
  if (pageWidth <= 0 || pageHeight <= 0) {
    return undefined;
  }
  const [left, top, right, bottom] = bbox;
  if (right <= left || bottom <= top) {
    return undefined;
  }
  return {
    left: clamp01(left / pageWidth),
    right: clamp01(right / pageWidth),
    top: clamp01(top / pageHeight),
    bottom: clamp01(bottom / pageHeight),
  };
};

const toPosix = (value: string): string => value.split(path.sep).join("/");

const formatPageIndex = (pageIndex: number): string =>
  String(pageIndex + 1).padStart(4, "0");

const ensureVisionAssetPath = async (
  jobDir: string,
  pageIndex: number,
  blockId: string,
  extension: string,
): Promise<string> => {
  const safeId = blockId.replace(/[^A-Za-z0-9_-]+/g, "");
  const pageDir = path.join(jobDir, "assets", "vision", `page-${formatPageIndex(pageIndex)}`);
  await mkdir(pageDir, { recursive: true });
  return path.join(pageDir, `${safeId || `block-${Date.now()}`}${extension}`);
};

const copyVisionAsset = async (
  workspaceDir: string,
  jobDir: string,
  pageIndex: number,
  block: VisionBlock,
): Promise<LayoutAsset | undefined> => {
  if (!block.image_path) return undefined;

  const sourcePath = path.resolve(workspaceDir, block.image_path);
  const extension = path.extname(sourcePath) || ".png";
  const destinationPath = await ensureVisionAssetPath(jobDir, pageIndex, block.id, extension);

  try {
    await copyFile(sourcePath, destinationPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }

  const metadata = await sharp(destinationPath).metadata();
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;

  return {
    id: `${formatPageIndex(pageIndex)}-${block.id}`,
    type: "image",
    fileName: path.basename(destinationPath),
    absolutePath: destinationPath,
    relativePath: toPosix(path.relative(jobDir, destinationPath)),
    width,
    height,
    pageIndex,
    segmentOrder: 0,
  };
};

export interface ImportVisionBlocksOptions {
  workspaceDir: string;
  jobDir: string;
  pages: VisionPageBlocks[];
  onLog?: (message: string) => void;
}

export const importVisionBlocks = async (
  options: ImportVisionBlocksOptions,
): Promise<Map<number, LayoutSegment[]>> => {
  const { workspaceDir, jobDir, pages, onLog } = options;
  const segmentsByPage = new Map<number, LayoutSegment[]>();
  let imported = 0;

  for (const page of pages) {
    const pageSegments: LayoutSegment[] = [];
    for (const block of page.blocks ?? []) {
      if (block.type !== "image" || !block.image_path) {
        continue;
      }

      const bbox = convertPixelBBox(block.bbox, page.width, page.height);
      if (!bbox) {
        continue;
      }

      const asset = await copyVisionAsset(workspaceDir, jobDir, page.page, block);
      if (!asset) {
        continue;
      }

      pageSegments.push({
        id: `vision-${block.id}`,
        order: pageSegments.length,
        type: "figure",
        source: "vision",
        caption: block.text ?? undefined,
        bbox,
        asset,
        raw: { visionBlock: block },
      });
    }

    if (pageSegments.length > 0) {
      segmentsByPage.set(page.page, pageSegments);
      imported += pageSegments.length;
    }
  }

  if (imported > 0) {
    onLog?.(`Vision model produced ${imported} image block(s) across ${segmentsByPage.size} page(s).`);
  } else {
    onLog?.("Vision model did not produce any usable image blocks.");
  }

  return segmentsByPage;
};



