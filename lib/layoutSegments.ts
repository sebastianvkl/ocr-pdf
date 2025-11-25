import { randomUUID } from "node:crypto";

import {
  type LayoutSegment,
  type LayoutSegmentType,
  type LayoutPageMeta,
  type NormalizedBBox,
  type OcrLayoutPayload,
  type ParsedPageLayout,
} from "./types";

const SEGMENT_TYPES: LayoutSegmentType[] = [
  "text",
  "figure",
  "image",
  "table",
  "equation",
  "separator",
  "other",
];

const isSegmentType = (value: unknown): value is LayoutSegmentType => {
  return typeof value === "string" && SEGMENT_TYPES.includes(value as LayoutSegmentType);
};

const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const clampNormalized = (value: number): number =>
  Math.min(Math.max(value, 0), 1);

const buildNormalizedBBox = (
  left: number,
  top: number,
  right: number,
  bottom: number,
): NormalizedBBox | undefined => {
  const normalizedLeft = clampNormalized(left);
  const normalizedTop = clampNormalized(top);
  const normalizedRight = clampNormalized(right);
  const normalizedBottom = clampNormalized(bottom);

  if (
    normalizedLeft >= normalizedRight ||
    normalizedTop >= normalizedBottom
  ) {
    return undefined;
  }

  return {
    left: normalizedLeft,
    top: normalizedTop,
    right: normalizedRight,
    bottom: normalizedBottom,
  };
};

const normalizeBBox = (
  bbox: unknown,
  pageMeta?: LayoutPageMeta,
): NormalizedBBox | undefined => {
  if (!Array.isArray(bbox) || bbox.length < 4) {
    return undefined;
  }

  const [leftRaw, topRaw, rightRaw, bottomRaw] = bbox;
  const left = toFiniteNumber(leftRaw);
  const top = toFiniteNumber(topRaw);
  const right = toFiniteNumber(rightRaw);
  const bottom = toFiniteNumber(bottomRaw);

  if (
    left === undefined ||
    top === undefined ||
    right === undefined ||
    bottom === undefined
  ) {
    return undefined;
  }

  const attemptNormalized = buildNormalizedBBox(left, top, right, bottom);
  if (attemptNormalized) {
    return attemptNormalized;
  }

  const widthPx = pageMeta?.pageWidthPx;
  const heightPx = pageMeta?.pageHeightPx;
  const hasWidth = typeof widthPx === "number" && widthPx > 0;
  const hasHeight = typeof heightPx === "number" && heightPx > 0;

  if (hasWidth || hasHeight) {
    const absoluteCoords = buildNormalizedBBox(
      hasWidth ? left / (widthPx as number) : left,
      hasHeight ? top / (heightPx as number) : top,
      hasWidth ? right / (widthPx as number) : right,
      hasHeight ? bottom / (heightPx as number) : bottom,
    );
    if (absoluteCoords) {
      return absoluteCoords;
    }
  }

  if (hasWidth && hasHeight) {
    const widthAsDimension = buildNormalizedBBox(
      left / (widthPx as number),
      top / (heightPx as number),
      (left + right) / (widthPx as number),
      (top + bottom) / (heightPx as number),
    );
    if (widthAsDimension) {
      return widthAsDimension;
    }
  }

  const maxMagnitude = Math.max(
    Math.abs(left),
    Math.abs(top),
    Math.abs(right),
    Math.abs(bottom),
  );

  if (Number.isFinite(maxMagnitude) && maxMagnitude > 1 && maxMagnitude <= 100) {
    const percentCoords = buildNormalizedBBox(
      left / 100,
      top / 100,
      right / 100,
      bottom / 100,
    );
    if (percentCoords) {
      return percentCoords;
    }

    const percentDimensions = buildNormalizedBBox(
      left / 100,
      top / 100,
      (left + right) / 100,
      (top + bottom) / 100,
    );
    if (percentDimensions) {
      return percentDimensions;
    }
  }

  return undefined;
};

const sanitizeString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const sanitizeConfidence = (value: unknown): number | undefined => {
  const parsed = toFiniteNumber(value);
  if (parsed === undefined) return undefined;
  if (parsed < 0 || parsed > 1) return undefined;
  return parsed;
};

const buildSegmentId = (pageIndex: number, order: number): string =>
  `page-${String(pageIndex + 1).padStart(4, "0")}-seg-${String(order + 1).padStart(4, "0")}-${randomUUID()}`;

const parseSegment = (
  value: unknown,
  pageIndex: number,
  order: number,
  pageMeta?: LayoutPageMeta,
): LayoutSegment | undefined => {
  if (!value || typeof value !== "object") {
    return undefined;
  }

  const candidate = value as Record<string, unknown>;
  const typeRaw =
    candidate.type ??
    candidate.kind ??
    candidate.segment_type ??
    candidate.segmentType;
  const type = isSegmentType(typeRaw) ? typeRaw : "other";

  const bbox = normalizeBBox(candidate.bbox, pageMeta);
  const markdown = sanitizeString(
    candidate.markdown ?? candidate.text ?? candidate.content,
  );
  const caption = sanitizeString(candidate.caption ?? candidate.title);
  const confidence = sanitizeConfidence(candidate.confidence);

  return {
    id: buildSegmentId(pageIndex, order),
    order,
    type,
    source: "layout",
    bbox,
    markdown,
    caption,
    confidence,
    raw: value,
  };
};

const parseSegments = (
  payload: OcrLayoutPayload | undefined,
  pageIndex: number,
  pageMeta?: LayoutPageMeta,
): LayoutSegment[] => {
  if (!payload) return [];
  const rawSegments = Array.isArray(payload.segments) ? payload.segments : [];

  const segments: LayoutSegment[] = [];
  for (const [order, rawSegment] of rawSegments.entries()) {
    const parsed = parseSegment(rawSegment, pageIndex, order, pageMeta);
    if (parsed) {
      segments.push(parsed);
    }
  }
  return segments;
};

const parseMeta = (value: unknown): LayoutPageMeta | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;

  const width =
    toFiniteNumber(record.page_width_px ?? record.pageWidthPx ?? record.width) ??
    undefined;
  const height =
    toFiniteNumber(record.page_height_px ?? record.pageHeightPx ?? record.height) ??
    undefined;

  if (width === undefined && height === undefined) {
    return undefined;
  }

  return {
    pageWidthPx: width,
    pageHeightPx: height,
  };
};

export const parseLayoutPayload = (
  payload: OcrLayoutPayload | undefined,
  pageIndex: number,
): ParsedPageLayout => {
  const meta = parseMeta(payload?.meta);
  return {
    segments: parseSegments(payload, pageIndex, meta),
    meta,
  };
};


