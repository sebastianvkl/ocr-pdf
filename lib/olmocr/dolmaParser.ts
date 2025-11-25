import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";

import { parseLayoutPayload } from "@/lib/layoutSegments";
import type { LayoutSegment, ParsedPageLayout } from "@/lib/types";

type JsonRecord = Record<string, unknown>;

const asRecord = (value: unknown): JsonRecord | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonRecord;
};

const getNested = (record: JsonRecord, path: string[]): unknown => {
  let current: unknown = record;
  for (const key of path) {
    if (!current || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      return undefined;
    }
    current = (current as JsonRecord)[key];
  }
  return current;
};

const getNestedRecord = (
  record: JsonRecord,
  path: string[],
): JsonRecord | undefined => {
  const value = getNested(record, path);
  return asRecord(value);
};

const toFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    const parsed = Number.parseFloat(trimmed);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
};

const parsePageIndexFromString = (
  value: string,
  assumeOneBased: boolean,
): number | undefined => {
  const match = value.match(/(\d+)/g);
  if (!match || match.length === 0) {
    return undefined;
  }
  const numeric = Number.parseInt(match[match.length - 1] ?? "", 10);
  if (!Number.isFinite(numeric)) {
    return undefined;
  }
  const candidate = assumeOneBased ? numeric - 1 : numeric;
  return candidate >= 0 ? candidate : undefined;
};

const parsePageIndexValue = (
  value: unknown,
  assumeOneBased: boolean,
): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) {
    const normalized = assumeOneBased ? value - 1 : value;
    return normalized >= 0 ? Math.floor(normalized) : undefined;
  }
  if (typeof value === "string") {
    return parsePageIndexFromString(value, assumeOneBased);
  }
  return undefined;
};

const detectPageIndex = (record: JsonRecord): number | undefined => {
  const zeroBasedPaths: string[][] = [
    ["page_index"],
    ["pageIndex"],
    ["page", "page_index"],
    ["page", "pageIndex"],
    ["meta", "page_index"],
    ["metadata", "page_index"],
    ["source", "page_index"],
    ["source", "page", "page_index"],
  ];

  const oneBasedPaths: string[][] = [
    ["page_num"],
    ["pageNumber"],
    ["page", "page_num"],
    ["page", "page_number"],
    ["page", "pageNumber"],
    ["meta", "page_num"],
    ["metadata", "page_num"],
    ["source", "page_num"],
    ["source", "page", "page_num"],
  ];

  const idPaths: string[][] = [
    ["page_id"],
    ["pageId"],
    ["page", "page_id"],
    ["page", "pageId"],
    ["meta", "page_id"],
    ["metadata", "page_id"],
    ["source", "page_id"],
    ["source", "page", "page_id"],
  ];

  for (const path of zeroBasedPaths) {
    const value = getNested(record, path);
    const parsed = parsePageIndexValue(value, false);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  for (const path of oneBasedPaths) {
    const value = getNested(record, path);
    const parsed = parsePageIndexValue(value, true);
    if (parsed !== undefined) {
      return parsed;
    }
  }

  for (const path of idPaths) {
    const value = getNested(record, path);
    if (typeof value === "string") {
      const parsed = parsePageIndexFromString(value, true);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }

  const fallbackSearch = (value: unknown, depth: number): number | undefined => {
    if (!value || depth > 3) {
      return undefined;
    }

    if (Array.isArray(value)) {
      for (const entry of value) {
        const found = fallbackSearch(entry, depth + 1);
        if (found !== undefined) {
          return found;
        }
      }
      return undefined;
    }

    if (typeof value === "object") {
      const objectValue = value as JsonRecord;
      for (const [key, child] of Object.entries(objectValue)) {
        if (typeof child === "number" && Number.isFinite(child)) {
          if (/page.*(index|idx)/i.test(key)) {
            if (child >= 0) {
              return Math.floor(child);
            }
          }
          if (/page.*(num|number)/i.test(key) && child >= 1) {
            return Math.floor(child - 1);
          }
        }

        if (typeof child === "string") {
          if (/page.*(index|idx)/i.test(key)) {
            const parsed = parsePageIndexFromString(child, false);
            if (parsed !== undefined) {
              return parsed;
            }
          }
          if (/page.*(num|number|id)/i.test(key)) {
            const parsed = parsePageIndexFromString(child, true);
            if (parsed !== undefined) {
              return parsed;
            }
          }
        }

        const nested = fallbackSearch(child, depth + 1);
        if (nested !== undefined) {
          return nested;
        }
      }
    }

    return undefined;
  };

  return fallbackSearch(record, 0);
};

const NUMBER_KEY_SETS = [
  ["page_width_px", "pageWidthPx", "page_width", "pageWidth", "width"],
  ["page_height_px", "pageHeightPx", "page_height", "pageHeight", "height"],
  ["image_width", "imageWidth"],
  ["image_height", "imageHeight"],
];

const pullNumberFromContainer = (
  container: unknown,
  keys: string[],
): number | undefined => {
  const record = asRecord(container);
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    const parsed = toFiniteNumber(value);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
};

const extractPageMeta = (record: JsonRecord): JsonRecord | undefined => {
  const containers: Array<JsonRecord | undefined> = [
    record,
    getNestedRecord(record, ["page"]),
    getNestedRecord(record, ["page", "meta"]),
    getNestedRecord(record, ["page", "layout"]),
    getNestedRecord(record, ["meta"]),
    getNestedRecord(record, ["metadata"]),
    getNestedRecord(record, ["source"]),
    getNestedRecord(record, ["source", "page"]),
  ];

  let width: number | undefined;
  let height: number | undefined;

  for (const container of containers) {
    if (width === undefined) {
      width = pullNumberFromContainer(container, NUMBER_KEY_SETS[0]!);
    }
    if (height === undefined) {
      height = pullNumberFromContainer(container, NUMBER_KEY_SETS[1]!);
    }
    if (width !== undefined && height !== undefined) {
      break;
    }
  }

  if (width === undefined || height === undefined) {
    for (const container of containers) {
      if (width === undefined) {
        width = pullNumberFromContainer(container, NUMBER_KEY_SETS[2]!);
      }
      if (height === undefined) {
        height = pullNumberFromContainer(container, NUMBER_KEY_SETS[3]!);
      }
      if (width !== undefined && height !== undefined) {
        break;
      }
    }
  }

  if (width === undefined && height === undefined) {
    return undefined;
  }

  const meta: JsonRecord = {};
  if (width !== undefined) {
    meta.page_width_px = width;
  }
  if (height !== undefined) {
    meta.page_height_px = height;
  }
  return meta;
};

const isSegmentCandidate = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as JsonRecord;
  const bbox = record.bbox ?? record.image_bbox ?? record.box ?? record.rect;
  const type =
    record.type ?? record.segment_type ?? record.segmentType ?? record.kind ?? record.label;
  if (Array.isArray(bbox) && bbox.length >= 4) {
    return true;
  }
  if (typeof type === "string" && type.trim().length > 0) {
    return true;
  }
  return false;
};

const findSegmentArray = (record: JsonRecord): unknown[] | undefined => {
  const containers: Array<JsonRecord | undefined> = [
    record,
    getNestedRecord(record, ["page"]),
    getNestedRecord(record, ["page", "layout"]),
    getNestedRecord(record, ["layout"]),
    getNestedRecord(record, ["content"]),
    getNestedRecord(record, ["data"]),
    getNestedRecord(record, ["blocks"]),
    getNestedRecord(record, ["source"]),
    getNestedRecord(record, ["source", "page"]),
  ];

  const keys = [
    "segments",
    "items",
    "layout",
    "layout_segments",
    "layoutSegments",
    "elements",
  ];

  for (const container of containers) {
    const containerRecord = asRecord(container);
    if (!containerRecord) continue;
    for (const key of keys) {
      const value = containerRecord[key];
      if (Array.isArray(value) && value.some(isSegmentCandidate)) {
        return value;
      }
    }
  }

  const visited = new Set<unknown>();

  const recursiveSearch = (value: unknown, depth: number): unknown[] | undefined => {
    if (!value || depth > 3 || visited.has(value)) {
      return undefined;
    }
    visited.add(value);

    if (Array.isArray(value)) {
      if (value.some(isSegmentCandidate)) {
        return value;
      }
      for (const entry of value) {
        const result = recursiveSearch(entry, depth + 1);
        if (result) {
          return result;
        }
      }
      return undefined;
    }

    if (typeof value === "object") {
      const recordValue = value as JsonRecord;
      for (const child of Object.values(recordValue)) {
        const result = recursiveSearch(child, depth + 1);
        if (result) {
          return result;
        }
      }
    }

    return undefined;
  };

  return recursiveSearch(record, 0);
};

const clamp01 = (value: number): number => {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
};

const extractRecordText = (record: JsonRecord): string | undefined => {
  const candidates = [
    record.text,
    record.markdown,
    record.content,
    record.body,
  ];

  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return candidate;
    }
  }

  return undefined;
};

const buildSyntheticTextSegments = (
  record: JsonRecord,
  pageIndex: number,
): LayoutSegment[] => {
  const text = extractRecordText(record);
  if (!text) {
    return [];
  }

  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return [];
  }

  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph.length > 0);

  const blocks = paragraphs.length > 0 ? paragraphs : [normalized];
  const total = blocks.length;

  return blocks.map((block, index) => {
    const slotTop = total > 0 ? index / total : 0;
    const slotBottom =
      total > 0 ? (index + 1) / total : 1;
    return {
      id: `page-${String(pageIndex + 1).padStart(4, "0")}-synthetic-${String(index + 1).padStart(4, "0")}-${randomUUID()}`,
      order: index,
      type: "text",
      source: "layout",
      bbox: {
        left: 0,
        right: 1,
        top: clamp01(slotTop),
        bottom: clamp01(slotBottom),
      },
      markdown: block,
      raw: { syntheticText: true },
    };
  });
};

const mergeLayouts = (
  existing: ParsedPageLayout,
  incoming: ParsedPageLayout,
): ParsedPageLayout => {
  if (existing.segments.length === 0) {
    return {
      segments: incoming.segments.map((segment, index) => ({
        ...segment,
        order: index,
      })),
      meta: incoming.meta ?? existing.meta,
    };
  }

  const mergedSegments = [...existing.segments];
  for (const segment of incoming.segments) {
    mergedSegments.push({
      ...segment,
      order: mergedSegments.length,
    });
  }

  return {
    segments: mergedSegments,
    meta: {
      ...(existing.meta ?? {}),
      ...(incoming.meta ?? {}),
    },
  };
};

const parseJsonlFile = async (
  filePath: string,
  onRecord: (record: JsonRecord) => void,
): Promise<void> => {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const rl = createInterface({
    input: stream,
    crlfDelay: Number.POSITIVE_INFINITY,
  });

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      const record = asRecord(parsed);
      if (record) {
        onRecord(record);
      }
    } catch (error) {
      console.warn(
        `Skipped invalid JSON line in ${filePath}: ${(error as Error).message}`,
      );
    }
  }
};

const collectJsonlFiles = async (
  directory: string,
  depth = 0,
  maxDepth = 5,
): Promise<string[]> => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const files: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(entryPath);
      continue;
    }

    if (entry.isDirectory() && depth < maxDepth) {
      const nested = await collectJsonlFiles(entryPath, depth + 1, maxDepth);
      if (nested.length > 0) {
        files.push(...nested);
      }
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
};

export const loadDolmaPageLayouts = async (
  workspaceDir: string,
): Promise<Map<number, ParsedPageLayout>> => {
  const candidateDirs = [
    path.join(workspaceDir, "documents"),
    path.join(workspaceDir, "results"),
  ];

  const discoveredFiles = new Set<string>();
  for (const dir of candidateDirs) {
    const files = await collectJsonlFiles(dir);
    for (const file of files) {
      discoveredFiles.add(file);
    }
  }

  const jsonlFiles = Array.from(discoveredFiles).sort((a, b) => a.localeCompare(b));

  const layouts = new Map<number, ParsedPageLayout>();

  for (const filePath of jsonlFiles) {
    await parseJsonlFile(filePath, (record) => {
      const pageIndex = detectPageIndex(record);
      if (pageIndex === undefined) {
        return;
      }

      const segmentsArray = findSegmentArray(record);
      const layoutPayload = {
        segments: segmentsArray,
        meta: extractPageMeta(record),
      };

      let layout = parseLayoutPayload(layoutPayload, pageIndex);

      if (layout.segments.length === 0) {
        const syntheticSegments = buildSyntheticTextSegments(record, pageIndex);
        if (syntheticSegments.length === 0) {
          return;
        }
        layout = {
          segments: syntheticSegments.map((segment, index) => ({
            ...segment,
            order: index,
          })),
          meta: layout.meta,
        };
      }

      const existing = layouts.get(pageIndex);
      if (existing) {
        layouts.set(pageIndex, mergeLayouts(existing, layout));
      } else {
        layouts.set(pageIndex, {
          segments: layout.segments.map((segment, index) => ({
            ...segment,
            order: index,
          })),
          meta: layout.meta,
        });
      }
    });
  }

  return layouts;
};

