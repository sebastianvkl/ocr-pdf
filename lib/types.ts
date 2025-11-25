import type { NormalizedBBox } from "./cropUtils";

export type JobStatus = "pending" | "running" | "error" | "completed";

export type ModelChoice = "olmocr";

export interface JobLogEntry {
  id: string;
  timestamp: number;
  message: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  model: ModelChoice;
  originalFilename: string;
  jobDir: string;
  totalPages: number;
  documentTotalPages: number;
  processedPages: number;
  fromPage?: number;
  toPage?: number;
  dpi: number;
  addPageBreaks: boolean;
  generateAzw3: boolean;
  hasAzw3: boolean;
  markdownPath?: string;
  azw3Path?: string;
  errorMessage?: string;
  runtimeMs?: number;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  logs: JobLogEntry[];
}

export interface JobProgress {
  jobId: string;
  status: JobStatus;
  totalPages: number;
  processedPages: number;
}

export type LayoutSegmentType =
  | "text"
  | "figure"
  | "image"
  | "table"
  | "equation"
  | "separator"
  | "other";

export type LayoutSegmentSource = "layout" | "placeholder" | "detector" | "vision";

export interface LayoutAsset {
  id: string;
  type: "image";
  fileName: string;
  relativePath: string;
  absolutePath: string;
  width: number;
  height: number;
  pageIndex: number;
  segmentOrder: number;
}

export interface LayoutSegment {
  id: string;
  order: number;
  type: LayoutSegmentType;
  source?: LayoutSegmentSource;
  bbox?: NormalizedBBox;
  markdown?: string;
  caption?: string;
  confidence?: number;
  raw?: unknown;
  asset?: LayoutAsset;
}

export interface LayoutPageMeta {
  pageWidthPx?: number;
  pageHeightPx?: number;
}

export interface ParsedPageLayout {
  segments: LayoutSegment[];
  meta?: LayoutPageMeta;
}

export interface OcrLayoutPayload {
  segments?: unknown;
  markdown?: unknown;
  meta?: unknown;
  [key: string]: unknown;
}

export interface OcrPageResult {
  rawResponse: string;
  layoutPayload?: OcrLayoutPayload;
  markdown: string;
}

export type { NormalizedBBox } from "./cropUtils";



