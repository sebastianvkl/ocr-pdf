import sharp from "sharp";

import type {
  LayoutSegment,
  NormalizedBBox,
  ParsedPageLayout,
} from "@/lib/types";

const MIN_OUTPUT_DIMENSION = 64;
const MIN_AREA_RATIO = 0.003;
const MAX_AREA_RATIO = 0.55;
const MIN_ASPECT_RATIO = 0.2;
const MAX_ASPECT_RATIO = 5;
const MIN_ENTROPY = 0.35;
const MIN_STDDEV = 6;
const MAX_DETECTION_WIDTH = 1024;
const TEXT_MASK_PADDING = 4;
const PIXEL_INTENSITY_THRESHOLD = 230;
const MIN_COMPONENT_PIXELS = 150;
const MIN_COMPONENT_AREA_RATIO = 0.002;
const MAX_COMPONENT_AREA_RATIO = 0.7;
const MIN_TEXT_SEGMENT_CHARS = 24;
const DETECTION_COMPONENT_PADDING = 20;
const MERGE_OVERLAP_THRESHOLD = 0.2;
const MERGE_GAP_PX = 24;

export interface DetectorFigure {
  pageIndex: number;
  bbox: NormalizedBBox;
  rect: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
  pageDimensions: {
    width: number;
    height: number;
  };
  caption?: string;
}

export type FigureDetectionsByPage = Map<number, DetectorFigure[]>;

const shouldMaskSegment = (segment: LayoutSegment): boolean => {
  if (!segment.bbox) return false;
  if (segment.type !== "text") return false;
  const contentLength =
    segment.markdown?.replace(/\s+/g, "").replace(/[^A-Za-z0-9]/g, "").length ?? 0;
  return contentLength >= MIN_TEXT_SEGMENT_CHARS;
};

const createTextMask = (
  layout: ParsedPageLayout,
  width: number,
  height: number,
): Uint8Array => {
  const mask = new Uint8Array(width * height);

  for (const segment of layout.segments) {
    if (!shouldMaskSegment(segment) || !segment.bbox) continue;

    const left = clamp(
      Math.floor(segment.bbox.left * width) - TEXT_MASK_PADDING,
      0,
      width,
    );
    const right = clamp(
      Math.ceil(segment.bbox.right * width) + TEXT_MASK_PADDING,
      0,
      width,
    );
    const top = clamp(
      Math.floor(segment.bbox.top * height) - TEXT_MASK_PADDING,
      0,
      height,
    );
    const bottom = clamp(
      Math.ceil(segment.bbox.bottom * height) + TEXT_MASK_PADDING,
      0,
      height,
    );

    for (let y = top; y < bottom; y += 1) {
      const rowStart = y * width;
      mask.fill(1, rowStart + left, rowStart + right);
    }
  }

  return mask;
};

interface ComponentBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  pixels: number;
}

const detectComponents = (
  data: Uint8Array,
  mask: Uint8Array,
  width: number,
  height: number,
): ComponentBox[] => {
  const visited = new Uint8Array(width * height);
  const components: ComponentBox[] = [];
  const threshold = PIXEL_INTENSITY_THRESHOLD;

  const neighbors = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
    [1, 1],
    [-1, 1],
    [1, -1],
    [-1, -1],
  ];

  const stack: number[] = [];
  for (let idx = 0; idx < data.length; idx += 1) {
    if (visited[idx] || mask[idx]) continue;
    if (data[idx] > threshold) continue;

    stack.length = 0;
    stack.push(idx);
    visited[idx] = 1;

    let pixels = 0;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;

    while (stack.length > 0) {
      const current = stack.pop()!;
      const x = current % width;
      const y = Math.floor(current / width);

      pixels += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      for (const [dx, dy] of neighbors) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const neighborIdx = ny * width + nx;
        if (visited[neighborIdx] || mask[neighborIdx]) continue;
        if (data[neighborIdx] > threshold) continue;
        visited[neighborIdx] = 1;
        stack.push(neighborIdx);
      }
    }

    if (pixels < MIN_COMPONENT_PIXELS) continue;
    const componentWidth = maxX - minX + 1;
    const componentHeight = maxY - minY + 1;
    const areaRatio = (componentWidth * componentHeight) / (width * height);
    if (areaRatio < MIN_COMPONENT_AREA_RATIO) {
      continue;
    }
    if (areaRatio > MAX_COMPONENT_AREA_RATIO) {
      // Treat a huge component (often the whole figure cluster) as a single bounding region.
      components.push({ minX, minY, maxX, maxY, pixels });
      continue;
    }

    components.push({
      minX,
      minY,
      maxX,
      maxY,
      pixels,
    });
  }

  return components;
};

const boxesOverlap = (a: ComponentBox, b: ComponentBox): boolean => {
  const expandedALeft = a.minX - MERGE_GAP_PX;
  const expandedATop = a.minY - MERGE_GAP_PX;
  const expandedARight = a.maxX + MERGE_GAP_PX;
  const expandedABottom = a.maxY + MERGE_GAP_PX;

  const expandedBLeft = b.minX - MERGE_GAP_PX;
  const expandedBTop = b.minY - MERGE_GAP_PX;
  const expandedBRight = b.maxX + MERGE_GAP_PX;
  const expandedBBottom = b.maxY + MERGE_GAP_PX;

  const intersectionLeft = Math.max(expandedALeft, expandedBLeft);
  const intersectionTop = Math.max(expandedATop, expandedBTop);
  const intersectionRight = Math.min(expandedARight, expandedBRight);
  const intersectionBottom = Math.min(expandedABottom, expandedBBottom);

  if (intersectionRight <= intersectionLeft || intersectionBottom <= intersectionTop) {
    return false;
  }

  const intersectionArea =
    (intersectionRight - intersectionLeft) * (intersectionBottom - intersectionTop);
  const areaA = (a.maxX - a.minX) * (a.maxY - a.minY);
  const areaB = (b.maxX - b.minX) * (b.maxY - b.minY);

  const overlapRatio = intersectionArea / Math.min(areaA, areaB);
  return overlapRatio >= MERGE_OVERLAP_THRESHOLD;
};

const mergeComponents = (components: ComponentBox[]): ComponentBox[] => {
  if (components.length <= 1) {
    return components;
  }

  const merged: ComponentBox[] = [];
  const visited = new Array<boolean>(components.length).fill(false);

  for (let i = 0; i < components.length; i += 1) {
    if (visited[i]) continue;
    visited[i] = true;

    const stack = [components[i]];
    let minX = components[i].minX;
    let minY = components[i].minY;
    let maxX = components[i].maxX;
    let maxY = components[i].maxY;
    let pixels = components[i].pixels;

    while (stack.length > 0) {
      const current = stack.pop()!;
      minX = Math.min(minX, current.minX);
      minY = Math.min(minY, current.minY);
      maxX = Math.max(maxX, current.maxX);
      maxY = Math.max(maxY, current.maxY);
      pixels += current.pixels;

      for (let j = 0; j < components.length; j += 1) {
        if (visited[j]) continue;
        if (boxesOverlap(current, components[j])) {
          visited[j] = true;
          stack.push(components[j]);
        }
      }
    }

    merged.push({
      minX,
      minY,
      maxX,
      maxY,
      pixels,
    });
  }

  return merged;
};

const detectFiguresFromLayout = async (
  pageIndex: number,
  pageImagePath: string,
  layout: ParsedPageLayout,
): Promise<DetectorFigure[] | undefined> => {
  const metadata = await sharp(pageImagePath).metadata();
  if (!metadata.width || !metadata.height) {
    return undefined;
  }

  const resizeWidth = Math.min(metadata.width, MAX_DETECTION_WIDTH);
  const { data, info } = await sharp(pageImagePath)
    .resize({ width: resizeWidth })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const downWidth = info.width;
  const downHeight = info.height;
  if (!downWidth || !downHeight) {
    return undefined;
  }

  const textMask = createTextMask(layout, downWidth, downHeight);
  const components = detectComponents(data, textMask, downWidth, downHeight);
  if (components.length === 0) {
    return undefined;
  }

  const scaleX = metadata.width / downWidth;
  const scaleY = metadata.height / downHeight;

  const mergedComponents = mergeComponents(components);

  const detectorFigures: DetectorFigure[] = [];

  for (const component of mergedComponents) {
    const left = clamp(
      Math.floor(component.minX * scaleX) - DETECTION_COMPONENT_PADDING,
      0,
      metadata.width!,
    );
    const top = clamp(
      Math.floor(component.minY * scaleY) - DETECTION_COMPONENT_PADDING,
      0,
      metadata.height!,
    );
    const right = clamp(
      Math.ceil((component.maxX + 1) * scaleX) + DETECTION_COMPONENT_PADDING,
      0,
      metadata.width!,
    );
    const bottom = clamp(
      Math.ceil((component.maxY + 1) * scaleY) + DETECTION_COMPONENT_PADDING,
      0,
      metadata.height!,
    );

    const rect = {
      left: Math.round(left),
      top: Math.round(top),
      width: Math.max(1, Math.round(right - left)),
      height: Math.max(1, Math.round(bottom - top)),
    };

    if (rect.width < MIN_OUTPUT_DIMENSION || rect.height < MIN_OUTPUT_DIMENSION) {
      continue;
    }

    const area = rect.width * rect.height;
    const pageArea = metadata.width * metadata.height;
    const areaRatio = pageArea > 0 ? area / pageArea : 0;
    if (areaRatio < MIN_AREA_RATIO || areaRatio > MAX_AREA_RATIO) {
      continue;
    }

    const aspectRatio = rect.width / rect.height;
    if (aspectRatio < MIN_ASPECT_RATIO || aspectRatio > MAX_ASPECT_RATIO) {
      continue;
    }

    let stats;
    try {
      const extracted = await sharp(pageImagePath)
        .extract({
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        })
        .raw()
        .toBuffer({ resolveWithObject: true });

      stats = await sharp(extracted.data, {
        raw: {
          width: extracted.info.width,
          height: extracted.info.height,
          channels: extracted.info.channels,
        },
      }).stats();
    } catch {
      continue;
    }

    const entropy = stats.entropy ?? 0;
    const avgStddev =
      stats.channels.reduce((sum, channel) => sum + (channel.stdev ?? 0), 0) /
      Math.max(1, stats.channels.length);

    if (entropy < MIN_ENTROPY || avgStddev < MIN_STDDEV) {
      continue;
    }

    const bbox: NormalizedBBox = {
      left: clamp(rect.left / metadata.width, 0, 1),
      top: clamp(rect.top / metadata.height, 0, 1),
      right: clamp((rect.left + rect.width) / metadata.width, 0, 1),
      bottom: clamp((rect.top + rect.height) / metadata.height, 0, 1),
    };

    detectorFigures.push({
      pageIndex,
      bbox,
      rect,
      pageDimensions: {
        width: metadata.width,
        height: metadata.height,
      },
      caption: "",
    });
  }

  if (detectorFigures.length === 0) {
    return undefined;
  }

  return detectorFigures;
};

interface DetectFromLayoutOptions {
  layoutsByPage: Map<number, ParsedPageLayout>;
  pageImages: Map<number, string>;
  pageIndices: number[];
  onLog?: (message: string) => void;
}

export const detectFiguresFromLayouts = async (
  options: DetectFromLayoutOptions,
): Promise<FigureDetectionsByPage> => {
  const { layoutsByPage, pageImages, pageIndices, onLog } = options;
  const results: FigureDetectionsByPage = new Map();

  for (const pageIndex of pageIndices) {
    const layout = layoutsByPage.get(pageIndex);
    if (!layout) {
      onLog?.(
        `Figure detector skipped page ${pageIndex + 1}: layout not found.`,
      );
      continue;
    }

    const imagePath = pageImages.get(pageIndex);
    if (!imagePath) {
      onLog?.(
        `Figure detector skipped page ${pageIndex + 1}: rendered image not found.`,
      );
      continue;
    }

    try {
      const figures = await detectFiguresFromLayout(pageIndex, imagePath, layout);
      if (figures && figures.length > 0) {
        results.set(pageIndex, figures);
        onLog?.(
          `Figure detector found ${figures.length} candidate(s) on page ${pageIndex + 1}.`,
        );
      } else {
        onLog?.(`Figure detector found no figures on page ${pageIndex + 1}.`);
      }
    } catch (error) {
      onLog?.(
        `Figure detector failed on page ${pageIndex + 1}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return results;
};

const clamp = (value: number, min: number, max: number): number => {
  if (Number.isNaN(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
};
