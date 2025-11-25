import { createReadStream } from "node:fs";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

import type { LayoutSegment, NormalizedBBox, ParsedPageLayout } from "@/lib/types";

const PLACEHOLDER_LINK_RE =
  /!\[([^\]]*)]\(\s*(page_\d+_\d+_\d+_\d+\.png)\s*(?:["'][^"']*["'])?\s*\)/gi;
const PLACEHOLDER_FILENAME_RE = /^page_(\d+)_(\d+)_(\d+)_(\d+)\.png$/i;

interface PlaceholderMatch {
  fileName: string;
  altText?: string;
}

interface PdfSpan {
  start: number;
  end: number;
  page: number;
}

interface Coordinates {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlaceholderSegmentMetadata {
  fileName: string;
  altText?: string;
  coordinates: Coordinates;
}

export interface PlaceholderSegmentBuildOptions {
  markdown?: string;
  workspaceJsonlPath?: string;
  pageImageDimensions: Map<number, { width: number; height: number }>;
  onLog?: (message: string) => void;
}

export interface PlaceholderSegmentBuildResult {
  segmentsByPage: Map<number, LayoutSegment[]>;
  unmatched: string[];
}

const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
};

const parsePdfPageSpans = (attributes: unknown): PdfSpan[] => {
  if (!attributes || typeof attributes !== "object") {
    return [];
  }

  const record = attributes as Record<string, unknown>;
  const candidate = record.pdf_page_numbers ?? record.pdfPageNumbers;
  if (!Array.isArray(candidate)) {
    return [];
  }

  const spans: PdfSpan[] = [];
  for (const entry of candidate) {
    if (!Array.isArray(entry) || entry.length < 3) continue;
    const [startRaw, endRaw, pageRaw] = entry;
    const start = Number.parseInt(String(startRaw), 10);
    const end = Number.parseInt(String(endRaw), 10);
    const page = Number.parseInt(String(pageRaw), 10);
    if (
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      Number.isFinite(page) &&
      end > start
    ) {
      spans.push({ start, end, page });
    }
  }

  return spans;
};

const buildPlaceholderMatches = (markdown?: string): PlaceholderMatch[] => {
  if (!markdown) return [];
  const matches: PlaceholderMatch[] = [];

  for (const match of markdown.matchAll(PLACEHOLDER_LINK_RE)) {
    const [, altRaw, fileName] = match;
    if (!fileName) continue;
    matches.push({
      fileName,
      altText: altRaw?.trim(),
    });
  }

  return matches;
};

const parseCoordinates = (fileName: string): Coordinates | undefined => {
  const match = PLACEHOLDER_FILENAME_RE.exec(fileName);
  if (!match) return undefined;
  const [, xRaw, yRaw, widthRaw, heightRaw] = match;
  const values = [xRaw, yRaw, widthRaw, heightRaw].map((value) =>
    Number.parseInt(value ?? "", 10),
  );
  if (values.some((value) => !Number.isFinite(value))) {
    return undefined;
  }
  const [x, y, width, height] = values as number[];
  if (width <= 0 || height <= 0) {
    return undefined;
  }
  return { x, y, width, height };
};

const buildPlaceholderPageMap = async (
  workspaceJsonlPath: string | undefined,
  placeholders: PlaceholderMatch[],
): Promise<Map<string, number>> => {
  const pending = new Set(placeholders.map((placeholder) => placeholder.fileName));
  const mapping = new Map<string, number>();

  if (!workspaceJsonlPath || pending.size === 0) {
    return mapping;
  }

  const stream = createReadStream(workspaceJsonlPath, { encoding: "utf8" });
  const rl = createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  for await (const line of rl) {
    if (pending.size === 0) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!parsed || typeof parsed !== "object") {
      continue;
    }

    const record = parsed as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text : undefined;
    if (!text) continue;
    const spans = parsePdfPageSpans(record.attributes);
    if (spans.length === 0) continue;

    for (const match of text.matchAll(PLACEHOLDER_LINK_RE)) {
      if (pending.size === 0) break;
      const fileName = match[2];
      if (!fileName || !pending.has(fileName)) continue;
      const charIndex = match.index ?? 0;
      let pageNumber: number | undefined;

      for (const span of spans) {
        if (charIndex >= span.start && charIndex < span.end) {
          pageNumber = span.page;
          break;
        }
      }

      if (pageNumber === undefined && spans.length === 1) {
        pageNumber = spans[0]!.page;
      }

      if (typeof pageNumber === "number" && Number.isFinite(pageNumber)) {
        mapping.set(fileName, Math.max(0, Math.floor(pageNumber - 1)));
        pending.delete(fileName);
      }
    }
  }

  return mapping;
};

const buildPlaceholderSegment = (
  metadata: PlaceholderSegmentMetadata,
  dimensions: { width: number; height: number },
): LayoutSegment | undefined => {
  const { x, y, width, height } = metadata.coordinates;
  if (width <= 0 || height <= 0) {
    return undefined;
  }

  const normalized: NormalizedBBox = {
    left: clamp01(x / dimensions.width),
    right: clamp01((x + width) / dimensions.width),
    // y is measured from the bottom edge in placeholder filenames; convert to top-origin.
    top: clamp01(1 - (y + height) / dimensions.height),
    bottom: clamp01(1 - y / dimensions.height),
  };

  if (normalized.left >= normalized.right || normalized.top >= normalized.bottom) {
    return undefined;
  }

  return {
    id: `placeholder-${randomUUID()}`,
    order: 0,
    type: "figure",
    source: "placeholder",
    caption: metadata.altText,
    bbox: normalized,
    raw: { placeholder: metadata },
  };
};

export const buildPlaceholderSegments = async (
  options: PlaceholderSegmentBuildOptions,
): Promise<PlaceholderSegmentBuildResult> => {
  const { markdown, workspaceJsonlPath, pageImageDimensions, onLog } = options;
  const matches = buildPlaceholderMatches(markdown);

  if (matches.length === 0) {
    return { segmentsByPage: new Map(), unmatched: [] };
  }

  const pageMap = await buildPlaceholderPageMap(workspaceJsonlPath, matches);
  const segmentsByPage = new Map<number, LayoutSegment[]>();
  const unmatched: string[] = [];

  for (const match of matches) {
    const coordinates = parseCoordinates(match.fileName);
    if (!coordinates) {
      unmatched.push(match.fileName);
      continue;
    }
    const pageIndex = pageMap.get(match.fileName);
    if (pageIndex === undefined) {
      unmatched.push(match.fileName);
      continue;
    }
    const dimensions = pageImageDimensions.get(pageIndex);
    if (!dimensions) {
      unmatched.push(match.fileName);
      continue;
    }

    const segment = buildPlaceholderSegment(
      {
        fileName: match.fileName,
        altText: match.altText,
        coordinates,
      },
      dimensions,
    );

    if (!segment) {
      unmatched.push(match.fileName);
      continue;
    }

    const list = segmentsByPage.get(pageIndex);
    if (list) {
      list.push(segment);
    } else {
      segmentsByPage.set(pageIndex, [segment]);
    }
  }

  if (segmentsByPage.size > 0) {
    const totalSegments = [...segmentsByPage.values()].reduce(
      (sum, entries) => sum + entries.length,
      0,
    );
    onLog?.(
      `Identified ${totalSegments} figure placeholder(s) across ${segmentsByPage.size} page(s).`,
    );
  } else if (matches.length > 0) {
    onLog?.("Figure placeholders detected but none could be mapped to rendered pages.");
  }

  return { segmentsByPage, unmatched };
};

const computeVerticalCenter = (segment: LayoutSegment): number | undefined => {
  if (!segment.bbox) return undefined;
  const { top, bottom } = segment.bbox;
  if (
    typeof top === "number" &&
    typeof bottom === "number" &&
    Number.isFinite(top) &&
    Number.isFinite(bottom)
  ) {
    return (top + bottom) / 2;
  }
  return undefined;
};

const resequenceSegments = (segments: LayoutSegment[]): LayoutSegment[] => {
  const decorated = segments.map((segment, index) => ({
    segment,
    index,
    position: computeVerticalCenter(segment),
    left: segment.bbox?.left ?? Number.POSITIVE_INFINITY,
    orderHint:
      typeof segment.order === "number" && Number.isFinite(segment.order)
        ? segment.order
        : Number.POSITIVE_INFINITY,
  }));

  decorated.sort((a, b) => {
    const aHasPosition = a.position !== undefined;
    const bHasPosition = b.position !== undefined;

    if (aHasPosition && bHasPosition) {
      if (a.position! !== b.position!) {
        return a.position! - b.position!;
      }
      if (a.left !== b.left) {
        return a.left - b.left;
      }
    } else if (aHasPosition) {
      return -1;
    } else if (bHasPosition) {
      return 1;
    }

    if (a.orderHint !== b.orderHint) {
      return a.orderHint - b.orderHint;
    }

    return a.index - b.index;
  });

  return decorated.map((entry, order) => ({
    ...entry.segment,
    order,
  }));
};

export const mergeSegmentsIntoLayouts = (
  layoutsByPage: Map<number, ParsedPageLayout>,
  segmentsByPage: Map<number, LayoutSegment[]>,
) => {
  for (const [pageIndex, placeholderSegments] of segmentsByPage) {
    if (placeholderSegments.length === 0) continue;
    const layout = layoutsByPage.get(pageIndex) ?? { segments: [] };
    const merged = [...layout.segments, ...placeholderSegments];
    const ordered = resequenceSegments(merged);
    layoutsByPage.set(pageIndex, {
      ...layout,
      segments: ordered,
      meta: layout.meta,
    });
  }
};


