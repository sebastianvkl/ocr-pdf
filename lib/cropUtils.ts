import sharp from "sharp";

export interface NormalizedBBox {
  left: number; // 0..1
  top: number; // 0..1
  right: number; // 0..1
  bottom: number; // 0..1
}

const MIN_OUTPUT_DIMENSION = 10;

interface ImageDimensions {
  width: number;
  height: number;
}

const dimensionCache = new Map<string, ImageDimensions>();

const clamp = (value: number, min: number, max: number): number => {
  if (Number.isNaN(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
};

const getImageDimensions = async (imagePath: string): Promise<ImageDimensions | null> => {
  const cached = dimensionCache.get(imagePath);
  if (cached) {
    return cached;
  }

  const metadata = await sharp(imagePath).metadata();
  if (!metadata.width || !metadata.height) {
    return null;
  }

  const dimensions = { width: metadata.width, height: metadata.height };
  dimensionCache.set(imagePath, dimensions);
  return dimensions;
};

const toPixelRect = (
  bbox: NormalizedBBox,
  dimensions: ImageDimensions,
): { left: number; top: number; width: number; height: number } | null => {
  if (
    bbox.left >= bbox.right ||
    bbox.top >= bbox.bottom ||
    bbox.left < 0 ||
    bbox.top < 0 ||
    bbox.right > 1 ||
    bbox.bottom > 1
  ) {
    return null;
  }

  const leftPx = clamp(Math.floor(bbox.left * dimensions.width), 0, dimensions.width - 1);
  const topPx = clamp(Math.floor(bbox.top * dimensions.height), 0, dimensions.height - 1);
  const rightPx = clamp(
    Math.ceil(bbox.right * dimensions.width),
    leftPx + 1,
    dimensions.width,
  );
  const bottomPx = clamp(
    Math.ceil(bbox.bottom * dimensions.height),
    topPx + 1,
    dimensions.height,
  );

  const width = clamp(rightPx - leftPx, 1, dimensions.width - leftPx);
  const height = clamp(bottomPx - topPx, 1, dimensions.height - topPx);

  if (width < MIN_OUTPUT_DIMENSION || height < MIN_OUTPUT_DIMENSION) {
    return null;
  }

  return {
    left: leftPx,
    top: topPx,
    width,
    height,
  };
};

export const cropSegment = async (
  pageImagePath: string,
  bbox: NormalizedBBox,
  outPath: string,
): Promise<{ width: number; height: number } | null> => {
  const dimensions = await getImageDimensions(pageImagePath);
  if (!dimensions) {
    return null;
  }

  const rect = toPixelRect(bbox, dimensions);
  if (!rect) {
    return null;
  }

  await sharp(pageImagePath)
    .extract({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    })
    .png()
    .toFile(outPath);

  return { width: rect.width, height: rect.height };
};


