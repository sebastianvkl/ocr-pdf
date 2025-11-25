import type { ParsedPageLayout, LayoutSegment } from "@/lib/types";

const sanitizeAltText = (value: string): string =>
  value.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").replace(/]/g, ")").trim();

const hasContent = (value: string | undefined): value is string =>
  Boolean(value && value.trim().length > 0);

const renderCaption = (caption: string | undefined): string | undefined => {
  if (!hasContent(caption)) return undefined;
  return `*${caption!.trim()}*`;
};

const renderSegment = (
  segment: LayoutSegment,
  assetIndex: number,
): { markdown?: string; usedAsset: boolean } => {
  const kind = segment.type;

  if (kind === "text" || kind === "separator" || kind === "other") {
    const text = segment.markdown?.trim();
    if (!hasContent(text)) {
      return { markdown: undefined, usedAsset: false };
    }
    return { markdown: text, usedAsset: false };
  }

  if (kind === "table" || kind === "equation") {
    const text = segment.markdown?.trim();
    if (hasContent(text)) {
      return { markdown: text, usedAsset: false };
    }
  }

  const caption = segment.caption?.trim();
  const fallbackAlt =
    caption ?? `${kind.charAt(0).toUpperCase()}${kind.slice(1)} ${assetIndex}`;

  if (segment.asset) {
    const alt = sanitizeAltText(fallbackAlt);
    const lines: string[] = [
      `![${alt}](${segment.asset.relativePath})`,
    ];

    const formattedCaption = renderCaption(caption);
    if (formattedCaption) {
      lines.push(formattedCaption);
    }

    const supplemental = segment.markdown?.trim();
    if (hasContent(supplemental) && supplemental !== caption) {
      lines.push(supplemental);
    }

    return {
      markdown: lines.join("\n\n"),
      usedAsset: true,
    };
  }

  if (hasContent(segment.markdown)) {
    return {
      markdown: segment.markdown.trim(),
      usedAsset: false,
    };
  }

  return { markdown: undefined, usedAsset: false };
};

interface PageComposition {
  markdown: string;
  usedSegments: number;
  usedAssets: number;
}

const composePage = (layout: ParsedPageLayout): PageComposition => {
  const segments = [...layout.segments].sort((a, b) => a.order - b.order);
  const blocks: string[] = [];
  let usedSegments = 0;
  let usedAssets = 0;

  for (const segment of segments) {
    const result = renderSegment(segment, usedAssets + 1);
    if (!result.markdown) {
      continue;
    }
    usedSegments += 1;
    if (result.usedAsset) {
      usedAssets += 1;
    }
    blocks.push(result.markdown);
  }

  const markdown = blocks.join("\n\n").trim();

  return {
    markdown,
    usedSegments,
    usedAssets,
  };
};

export interface ComposeFromLayoutsOptions {
  layoutsByPage: Map<number, ParsedPageLayout>;
  addPageBreaks: boolean;
}

export interface ComposeFromLayoutsResult {
  markdown: string;
  pageDetails: Array<{
    pageIndex: number;
    markdown: string;
    usedSegments: number;
    usedAssets: number;
  }>;
  totalAssets: number;
}

export const composeMarkdownFromLayouts = (
  options: ComposeFromLayoutsOptions,
): ComposeFromLayoutsResult => {
  const { layoutsByPage, addPageBreaks } = options;
  const sortedPages = [...layoutsByPage.keys()].sort((a, b) => a - b);

  const documentBlocks: string[] = [];
  const pageDetails: ComposeFromLayoutsResult["pageDetails"] = [];
  let totalAssets = 0;

  for (const [index, pageIndex] of sortedPages.entries()) {
    const layout = layoutsByPage.get(pageIndex);
    if (!layout) continue;

    const composition = composePage(layout);
    pageDetails.push({
      pageIndex,
      markdown: composition.markdown,
      usedSegments: composition.usedSegments,
      usedAssets: composition.usedAssets,
    });

    if (composition.markdown.length > 0) {
      documentBlocks.push(composition.markdown);
    }

    totalAssets += composition.usedAssets;

    const isLastPage = index === sortedPages.length - 1;
    if (!isLastPage) {
      if (addPageBreaks) {
        documentBlocks.push(`<!-- PAGE BREAK: ${pageIndex + 1} -->`);
      } else {
        documentBlocks.push("");
      }
    }
  }

  const normalizedBlocks = documentBlocks.filter((block, idx) => {
    if (block.trim().length > 0) return true;
    const next = documentBlocks[idx + 1];
    return Boolean(next && next.trim().length > 0);
  });

  let markdown = normalizedBlocks.join("\n\n").trim();
  if (markdown.length === 0) {
    markdown = "<!-- Document produced no content -->";
  }

  return {
    markdown,
    pageDetails,
    totalAssets,
  };
};

