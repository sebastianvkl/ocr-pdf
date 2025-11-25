import { type PageImageAsset } from "./pdfExtractImages";
import {
  type LayoutSegment,
  type ParsedPageLayout,
  type OcrPageResult,
} from "./types";

const ASSET_TYPES_WITH_CAPTION = new Set(["figure", "table", "equation"]);

interface ComposePageOptions {
  result: OcrPageResult;
  layout: ParsedPageLayout;
  pageNumber: number;
  fallbackImages?: PageImageAsset[];
}

const isNonEmpty = (value: string | undefined): value is string =>
  Boolean(value && value.trim().length > 0);

const renderTextContent = (segment: LayoutSegment): string | undefined => {
  if (!segment.markdown) return undefined;
  return segment.markdown.trim();
};

const buildImageMarkdown = (
  altText: string,
  relativePath: string,
  caption?: string,
): string => {
  const imageLine = `![${altText}](${relativePath})`;
  if (!isNonEmpty(caption)) {
    return imageLine;
  }
  return `${imageLine}\n\n*${caption.trim()}*`;
};

const renderAssetSegment = (
  segment: LayoutSegment,
  fallbackImage: PageImageAsset | undefined,
  figureIndex: number,
): string | undefined => {
  if (segment.asset) {
    const altText =
      segment.caption ??
      (ASSET_TYPES_WITH_CAPTION.has(segment.type)
        ? `${segment.type} ${figureIndex}`
        : `Segment asset ${figureIndex}`);
    return buildImageMarkdown(altText, segment.asset.relativePath, segment.caption);
  }

  if (fallbackImage) {
    const altText =
      segment.caption ??
      `Page image ${fallbackImage.orderWithinPage + 1}`;
    return buildImageMarkdown(altText, fallbackImage.relativePath, segment.caption);
  }

  return segment.markdown?.trim();
};

const appendRemainingFallbackImages = (queue: PageImageAsset[]): string[] => {
  if (queue.length === 0) return [];
  return queue.map((image) =>
    buildImageMarkdown(
      `Page image ${image.orderWithinPage + 1}`,
      image.relativePath,
      undefined,
    ),
  );
};

export interface ComposedPageResult {
  markdown: string;
  usedSegments: number;
  usedAssets: number;
}

export const composePageMarkdown = (options: ComposePageOptions): ComposedPageResult => {
  const { result, layout, fallbackImages, pageNumber } = options;
  const outputs: string[] = [];
  const queue = [...(fallbackImages ?? [])];
  let assetCounter = 0;

  if (layout.segments.length === 0) {
    const fallback = result.markdown.trim();
    const imageBlocks = appendRemainingFallbackImages(queue);
    const combined = [fallback, ...imageBlocks].filter(isNonEmpty).join("\n\n").trim();
    return {
      markdown: isNonEmpty(combined)
        ? combined
        : `<!-- Page ${pageNumber} produced no usable text -->`,
      usedSegments: 0,
      usedAssets: imageBlocks.length,
    };
  }

  for (const segment of layout.segments) {
    const normalizedType = segment.type;
    if (normalizedType === "text" || normalizedType === "separator" || normalizedType === "other") {
      const text = renderTextContent(segment);
      if (isNonEmpty(text)) {
        outputs.push(text);
      }
      continue;
    }

    let fallbackImage: PageImageAsset | undefined;
    if (!segment.asset && queue.length > 0) {
      fallbackImage = queue[0];
    }
    const figureIndex = assetCounter + 1;
    const rendered = renderAssetSegment(segment, fallbackImage, figureIndex);
    if (isNonEmpty(rendered)) {
      outputs.push(rendered);
      if (segment.asset) {
        assetCounter += 1;
      } else if (fallbackImage) {
        assetCounter += 1;
        queue.shift();
      }
    }
  }

  const leftovers = appendRemainingFallbackImages(queue);
  outputs.push(...leftovers);

  let markdown = outputs.join("\n\n").trim();

  if (!isNonEmpty(markdown)) {
    markdown = result.markdown.trim();
  }

  if (!isNonEmpty(markdown) && layout.segments.length > 0) {
    const textSegments = layout.segments
      .map((segment) => segment.markdown?.trim())
      .filter(isNonEmpty);
    if (textSegments.length > 0) {
      markdown = textSegments.join("\n\n").trim();
    }
  }

  if (!isNonEmpty(markdown)) {
    markdown = `<!-- Page ${pageNumber} produced no usable text -->`;
  }

  return {
    markdown,
    usedSegments: layout.segments.length,
    usedAssets: assetCounter,
  };
};


