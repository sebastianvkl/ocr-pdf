import { NextRequest, NextResponse } from "next/server";

import type { Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

import { cleanupMarkdown } from "@/lib/cleanup";
import { env } from "@/lib/env";
import {
  appendLog,
  completeJob,
  createJob,
  setJobError,
  setJobStatus,
  updateJob,
} from "@/lib/jobStore";
import { composeMarkdownFromLayouts } from "@/lib/olmocr/composeMarkdown";
import {
  detectFiguresFromLayouts,
  type DetectorFigure,
  type FigureDetectionsByPage,
} from "@/lib/olmocr/figureDetector";
import { extractFigureAssets } from "@/lib/olmocr/extractFigures";
import {
  buildPlaceholderSegments,
  mergeSegmentsIntoLayouts,
  type PlaceholderSegmentMetadata,
} from "@/lib/olmocr/placeholderSegments";
import {
  injectDetectedFiguresIntoMarkdown,
  type DetectedFigureAsset,
} from "@/lib/olmocr/figureInjection";
import { loadDolmaPageLayouts } from "@/lib/olmocr/dolmaParser";
import {
  PipelineAbortError,
  type PipelineLogStream,
  runOlmocrPipeline,
} from "@/lib/olmocr/runPipeline";
import { discoverMarkdownFiles, loadWorkspaceMarkdown } from "@/lib/olmocr/workspace";
import { pdfToPngPages } from "@/lib/pdfToImages";
import { discoverWorkspacePageImages } from "@/lib/workspacePageImages";
import { ModelChoice, type LayoutSegment, type ParsedPageLayout } from "@/lib/types";

export const runtime = "nodejs";

const parsePositiveInt = (
  value: FormDataEntryValue | null,
  fallback: number,
): number => {
  if (value === null) return fallback;
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const parseBoolean = (value: FormDataEntryValue | null): boolean => {
  if (value === null) return false;
  const normalized = String(value).toLowerCase();
  return ["1", "true", "yes", "on"].includes(normalized);
};

const isModelChoice = (value: FormDataEntryValue | null): value is ModelChoice =>
  value === "olmocr";

interface ProcessJobParams {
  jobId: string;
  pdfPath: string;
  jobDir: string;
  fromPage: number;
  toPage?: number;
  dpi: number;
  addPageBreaks: boolean;
  generateAzw3: boolean;
  originalFilename: string;
}

const convertMarkdownToAzw3 = async (
  markdownPath: string,
  jobDir: string,
  originalFilename: string,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const title =
      path.parse(originalFilename).name.trim() || "Converted Book";
    const azw3Path = path.join(jobDir, "book.azw3");
    const child = spawn(
      "ebook-convert",
      [markdownPath, azw3Path, "--title", title],
      { cwd: jobDir },
    );
    let stderr = "";

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(
          new Error(
            "ebook-convert not found on PATH. Install Calibre to enable AZW3 generation.",
          ),
        );
        return;
      }
      reject(error);
    });

    child.on("close", (code) => {
      if (code === 0) {
        resolve(azw3Path);
        return;
      }
      reject(
        new Error(
          `ebook-convert exited with code ${code}. stderr: ${stderr.trim()}`,
        ),
      );
    });
  });

interface RenderPageImagesOptions {
  pdfPath: string;
  fromPage: number;
  toPage?: number;
  dpi: number;
}

const renderCanonicalPageImages = async (
  options: RenderPageImagesOptions & { longestSide: number },
): Promise<{ pageImages: Map<number, string>; tempDir: string }> => {
  const { pdfPath, fromPage, toPage, dpi, longestSide } = options;
  const { pageFiles, tempDir } = await pdfToPngPages(pdfPath, {
    fromPage,
    toPage,
    dpi,
    longestSide,
  });

  const startIndex = Math.max(1, fromPage) - 1;
  const pageImages = new Map<number, string>();
  pageFiles.forEach((filePath, idx) => {
    pageImages.set(startIndex + idx, filePath);
  });

  return { pageImages, tempDir };
};

const loadPageImageDimensions = async (
  pageImages: Map<number, string>,
): Promise<Map<number, { width: number; height: number }>> => {
  const dimensions = new Map<number, { width: number; height: number }>();

  for (const [pageIndex, imagePath] of pageImages) {
    try {
      const metadata = await sharp(imagePath).metadata();
      if (metadata.width && metadata.height) {
        dimensions.set(pageIndex, { width: metadata.width, height: metadata.height });
      }
    } catch (error) {
      console.warn(
        `Failed to read dimensions for rendered page ${pageIndex + 1}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  return dimensions;
};

const cleanupArtifacts = async (
  jobId: string,
  pdfPath: string,
  tempDir?: string,
) => {
  const cleaned: string[] = [];

  try {
    await unlink(pdfPath);
    cleaned.push("input PDF");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[OCR job ${jobId}] Failed to delete input PDF`, error);
    }
  }

  if (tempDir) {
    try {
      await rm(tempDir, { recursive: true, force: true });
      cleaned.push("rendered page images");
    } catch (error) {
      console.warn(
        `[OCR job ${jobId}] Failed to delete rendered images directory`,
        error,
      );
    }
  }

  if (cleaned.length > 0) {
    appendLog(jobId, `Cleaned up ${cleaned.join(" and ")}.`);
  }
};

const createPipelineLogForwarder = (jobId: string) => {
  const makeHandler = (label: string) => {
    let buffer = "";

    const flush = () => {
      const trimmed = buffer.trim();
      if (trimmed.length > 0) {
        appendLog(jobId, `${label}: ${trimmed}`);
      }
      buffer = "";
    };

    return {
      push(chunk: string) {
        buffer += chunk.replace(/\r/g, "\n");
        const parts = buffer.split(/\n/);
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          const line = part.trim();
          if (line.length > 0) {
            appendLog(jobId, `${label}: ${line}`);
          }
        }
      },
      flush,
    };
  };

  const stdout = makeHandler("olmocr");
  const stderr = makeHandler("olmocr err");

  return {
    handle(stream: PipelineLogStream, chunk: string) {
      if (stream === "stdout") {
        stdout.push(chunk);
      } else {
        stderr.push(chunk);
      }
    },
    flush() {
      stdout.flush();
      stderr.flush();
    },
  };
};

const findPipelineMarkdown = async (
  workspaceDir: string,
  pdfPath: string,
): Promise<string | null> => {
  const candidates: string[] = [];

  const mdDir = path.join(workspaceDir, "markdown");
  try {
    const entries = await readdir(mdDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith(".md")) {
        candidates.push(path.join(mdDir, entry.name));
      }
    }
  } catch {
    // markdown directory absent; ignore
  }

  const pdfDir = path.dirname(pdfPath);
  const pdfBase = path.basename(pdfPath, path.extname(pdfPath));
  candidates.push(path.join(pdfDir, `${pdfBase}.md`));

  for (const candidate of candidates) {
    try {
      const stats = await stat(candidate);
      if (stats.isFile()) {
        return candidate;
      }
    } catch {
      // missing candidate; ignore
    }
  }

  return null;
};

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".svg",
]);

const toPosixPath = (value: string): string => value.split(path.sep).join("/");

const fileExists = async (filePath: string): Promise<boolean> => {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
};

const extractImageReferences = (markdown: string): string[] => {
  const references = new Set<string>();

  const markdownImageRegex =
    /!\[[^\]]*]\(\s*([^)]+?)\s*(?:["'][^"']*["'])?\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = markdownImageRegex.exec(markdown)) !== null) {
    if (match[1]) {
      references.add(match[1]);
    }
  }

  const htmlImageRegex = /<img\s[^>]*src=["']([^"']+)["'][^>]*>/gi;
  while ((match = htmlImageRegex.exec(markdown)) !== null) {
    if (match[1]) {
      references.add(match[1]);
    }
  }

  return Array.from(references);
};

const sanitizeRelativeImagePath = (input: string): string | undefined => {
  const trimmed = input.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed || /^[a-z]+:/i.test(trimmed) || trimmed.startsWith("//")) {
    return undefined;
  }

  const withoutFragment = trimmed.split("#")[0] ?? trimmed;
  const withoutQuery = withoutFragment.split("?")[0] ?? withoutFragment;
  const normalized = path
    .normalize(withoutQuery)
    .replace(/^(\.\.[/\\])+/, "")
    .replace(/^[./\\]+/, "");

  if (!normalized || path.isAbsolute(normalized)) {
    return undefined;
  }

  const extension = path.extname(normalized).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) {
    return undefined;
  }

  return normalized.split(path.sep).join("/");
};

const rewriteImageReferences = (
  markdown: string,
  replacements: Record<string, string>,
): string => {
  if (Object.keys(replacements).length === 0) {
    return markdown;
  }

  const withMarkdownImages = markdown.replace(
    /!\[[^\]]*]\(\s*([^)]+?)\s*(?:["'][^"']*["'])?\s*\)/g,
    (fullMatch, url: string) => {
      const sanitized = sanitizeRelativeImagePath(url);
      if (!sanitized) {
        return fullMatch;
      }
      const replacement = replacements[sanitized];
      if (!replacement) {
        return fullMatch;
      }
      return fullMatch.replace(url, replacement);
    },
  );

  return withMarkdownImages.replace(
    /<img\s[^>]*src=["']([^"']+)["'][^>]*>/gi,
    (fullMatch, url: string) => {
      const sanitized = sanitizeRelativeImagePath(url);
      if (!sanitized) {
        return fullMatch;
      }
      const replacement = replacements[sanitized];
      if (!replacement) {
        return fullMatch;
      }
      return fullMatch.replace(url, replacement);
    },
  );
};

const PLACEHOLDER_LINK_RE =
  /(!\[[^\]]*]\(\s*)(page_\d+_\d+_\d+_\d+\.png)(\s*(?:["'][^"']*["'])?\s*\))/gi;

const rewritePlaceholderReferences = (
  markdown: string,
  replacements: Map<string, string>,
): string => {
  if (replacements.size === 0) {
    return markdown;
  }

  return markdown.replace(
    PLACEHOLDER_LINK_RE,
    (fullMatch, prefix: string, fileName: string, suffix: string) => {
      const replacement =
        replacements.get(fileName) ?? replacements.get(fileName.toLowerCase());
      if (!replacement) {
        return fullMatch;
      }
      return `${prefix}${replacement}${suffix}`;
    },
  );
};

const FIGURE_LIKE_TYPES = new Set(["figure", "image", "table", "equation"]);

const pageHasFigureCandidates = (layout: ParsedPageLayout | undefined): boolean => {
  if (!layout) return false;
  return layout.segments.some((segment) => FIGURE_LIKE_TYPES.has(segment.type));
};

const summarizeSegmentSources = (
  layoutsByPage: Map<number, ParsedPageLayout>,
): Record<string, number> => {
  const summary: Record<string, number> = {};
  for (const layout of layoutsByPage.values()) {
    for (const segment of layout.segments) {
      const source = segment.source ?? "layout";
      summary[source] = (summary[source] ?? 0) + 1;
    }
  }
  return summary;
};

const convertDetectionsToSegments = (
  detectionsByPage: FigureDetectionsByPage,
): Map<number, LayoutSegment[]> => {
  const segments = new Map<number, LayoutSegment[]>();
  for (const [pageIndex, figures] of detectionsByPage) {
    if (figures.length === 0) continue;
    const converted = figures.map((figure) => ({
      id: `detector-${pageIndex + 1}-${randomUUID()}`,
      order: 0,
      type: "figure" as const,
      source: "detector" as const,
      caption: figure.caption,
      bbox: figure.bbox,
      raw: { detector: figure },
    }));
    segments.set(pageIndex, converted);
  }
  return segments;
};

const isPlaceholderRaw = (
  raw: unknown,
): raw is { placeholder: PlaceholderSegmentMetadata } => {
  return (
    Boolean(raw) &&
    typeof raw === "object" &&
    "placeholder" in (raw as Record<string, unknown>)
  );
};

const isDetectorRaw = (raw: unknown): raw is { detector: DetectorFigure } => {
  return (
    Boolean(raw) &&
    typeof raw === "object" &&
    "detector" in (raw as Record<string, unknown>)
  );
};

const collectSegmentAssetMetadata = (
  layoutsByPage: Map<number, ParsedPageLayout>,
): {
  placeholderRewrites: Map<string, string>;
  detectorAssets: DetectedFigureAsset[];
} => {
  const placeholderRewrites = new Map<string, string>();
  const detectorAssets: DetectedFigureAsset[] = [];

  for (const [pageIndex, layout] of layoutsByPage) {
    for (const segment of layout.segments) {
      if (!segment.asset) continue;
      if (segment.source === "placeholder" && isPlaceholderRaw(segment.raw)) {
        placeholderRewrites.set(
          segment.raw.placeholder.fileName,
          segment.asset.relativePath,
        );
        continue;
      }

      if (segment.source === "detector" && isDetectorRaw(segment.raw)) {
        const detector = segment.raw.detector;
        detectorAssets.push({
          pageIndex,
          pageNumber: pageIndex + 1,
          caption: segment.caption ?? detector.caption ?? undefined,
          relativePath: segment.asset.relativePath,
          width: segment.asset.width,
          height: segment.asset.height,
          sourceRect: {
            x: detector.rect.left,
            y: detector.rect.top,
            width: detector.rect.width,
            height: detector.rect.height,
          },
        });
      }
    }
  }

  return { placeholderRewrites, detectorAssets };
};

interface CopyReferencedImagesOptions {
  references: string[];
  jobDir: string;
  workspaceDir: string;
  pdfDir: string;
  workspaceMarkdownPath?: string;
  assetRootRelative?: string;
}

interface DiscoveredImageEntry {
  absolutePath: string;
  relativePath: string;
}

const collectImageEntriesFromRoot = async (
  rootDir: string,
  currentDir = rootDir,
  depth = 0,
  maxDepth = 6,
): Promise<DiscoveredImageEntry[]> => {
  if (depth > maxDepth) {
    return [];
  }

  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const discovered: DiscoveredImageEntry[] = [];

  for (const entry of entries) {
    const absolutePath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectImageEntriesFromRoot(
        rootDir,
        absolutePath,
        depth + 1,
        maxDepth,
      );
      if (nested.length > 0) {
        discovered.push(...nested);
      }
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const ext = path.extname(entry.name).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      continue;
    }

    discovered.push({
      absolutePath,
      relativePath: toPosixPath(path.relative(rootDir, absolutePath)),
    });
  }

  return discovered;
};

const collectImageEntriesAcrossRoots = async (
  roots: string[],
): Promise<DiscoveredImageEntry[]> => {
  const dedupedRoots = Array.from(
    new Set(
      roots
        .map((root) => path.resolve(root))
        .filter((root) => root && root.trim().length > 0),
    ),
  );

  const discovered: DiscoveredImageEntry[] = [];
  for (const root of dedupedRoots) {
    const entries = await collectImageEntriesFromRoot(root);
    if (entries.length > 0) {
      discovered.push(...entries);
    }
  }
  return discovered;
};

const findWorkspaceJsonl = async (workspaceDir: string): Promise<string | null> => {
  const resultsDir = path.join(workspaceDir, "results");
  let entries: Dirent[];
  try {
    entries = await readdir(resultsDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }

  const files = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.toLowerCase().endsWith(".jsonl") &&
        entry.name.startsWith("output_"),
    )
    .map((entry) => path.join(resultsDir, entry.name))
    .sort((a, b) => a.localeCompare(b));

  return files[0] ?? null;
};

const copyReferencedImages = async (
  options: CopyReferencedImagesOptions,
): Promise<{
  copied: number;
  missing: string[];
  replacements: Record<string, string>;
}> => {
  const {
    references,
    jobDir,
    workspaceDir,
    pdfDir,
    workspaceMarkdownPath,
    assetRootRelative,
  } = options;
  const seen = new Set<string>();
  let copied = 0;
  const missing: string[] = [];
  const replacements: Record<string, string> = {};
  const assetsRelativeRoot = assetRootRelative ?? "assets";
  const assetsRoot = path.join(jobDir, assetsRelativeRoot);
  let discoveredImagesPromise: Promise<DiscoveredImageEntry[]> | undefined;

  const resolveDiscoveredImages = () => {
    if (!discoveredImagesPromise) {
      discoveredImagesPromise = collectImageEntriesAcrossRoots([
        workspaceDir,
        path.join(workspaceDir, "markdown"),
        pdfDir,
        path.join(pdfDir, "markdown"),
      ]);
    }
    return discoveredImagesPromise;
  };

  for (const reference of references) {
    const normalized = sanitizeRelativeImagePath(reference);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);

    const normalizedForDestination = normalized.startsWith(
      `${assetsRelativeRoot}/`,
    )
      ? normalized.slice(assetsRelativeRoot.length + 1)
      : normalized;
    const destinationPath = path.join(assetsRoot, normalizedForDestination);
    const destinationDir = path.dirname(destinationPath);

    if (await fileExists(destinationPath)) {
      replacements[normalized] = toPosixPath(path.relative(jobDir, destinationPath));
      continue;
    }

    const candidatePaths = new Set<string>();
    const candidateDirs = new Set<string>();
    if (workspaceMarkdownPath) {
      const baseDir = path.dirname(workspaceMarkdownPath);
      candidateDirs.add(baseDir);
      candidateDirs.add(path.join(baseDir, "markdown"));
    }
    candidateDirs.add(workspaceDir);
    candidateDirs.add(path.join(workspaceDir, "markdown"));
    candidateDirs.add(pdfDir);
    candidateDirs.add(path.join(pdfDir, "markdown"));

    for (const dir of candidateDirs) {
      candidatePaths.add(path.resolve(dir, reference));
      candidatePaths.add(path.resolve(dir, normalized));
    }

    let copiedThis = false;
    for (const candidate of candidatePaths) {
      try {
        const stats = await stat(candidate);
        if (!stats.isFile()) {
          continue;
        }
        await mkdir(destinationDir, { recursive: true });
        await copyFile(candidate, destinationPath);
        copied += 1;
        copiedThis = true;
        replacements[normalized] = toPosixPath(path.relative(jobDir, destinationPath));
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }
        throw error;
      }
    }

    if (!copiedThis) {
      const workspaceImages = await resolveDiscoveredImages();
      const normalizedLower = normalized.toLowerCase();
      const match = workspaceImages.find((entry) => {
        const relativeLower = entry.relativePath.toLowerCase();
        if (relativeLower === normalizedLower) {
          return true;
        }
        return relativeLower.endsWith(`/${normalizedLower}`);
      });

      if (match) {
        await mkdir(destinationDir, { recursive: true });
        await copyFile(match.absolutePath, destinationPath);
        copied += 1;
        copiedThis = true;
        replacements[normalized] = toPosixPath(path.relative(jobDir, destinationPath));
      }
    }

    if (!copiedThis) {
      missing.push(normalized);
    }
  }

  return { copied, missing, replacements };
};

const processJob = async (params: ProcessJobParams): Promise<void> => {
  const {
    jobId,
    pdfPath,
    jobDir,
    fromPage,
    toPage,
    dpi,
    addPageBreaks,
    generateAzw3,
    originalFilename,
  } = params;

  const jobStart = Date.now();
  const workspaceDir = path.join(jobDir, "workspace");
  const safeFromPage = Math.max(1, fromPage);
  const safeToPage =
    typeof toPage === "number" && Number.isFinite(toPage) && toPage > 0
      ? Math.max(safeFromPage, toPage)
      : undefined;

  const pipelineLogger = createPipelineLogForwarder(jobId);
  let fallbackRenderedPageDir: string | undefined;

  try {
    setJobStatus(jobId, "running");
    appendLog(
      jobId,
      `Job started. Invoking olmOCR pipeline with model ${env.olmocrModel}.`,
    );

    await runOlmocrPipeline({
      workspaceDir,
      pdfPath,
      onLog: (stream, chunk) => pipelineLogger.handle(stream, chunk),
    });
    pipelineLogger.flush();
    appendLog(jobId, "olmOCR pipeline completed. Processing workspace artifacts...");

    const workspaceJsonlPath = await findWorkspaceJsonl(workspaceDir);

    const pipelineMarkdownSourcePath = await findPipelineMarkdown(workspaceDir, pdfPath);
    let pipelineMarkdownPath: string | undefined;
    let pipelineMarkdownContent: string | undefined;

    if (pipelineMarkdownSourcePath) {
      const jobPipelinePath = path.join(jobDir, "input.md");
      try {
        await copyFile(pipelineMarkdownSourcePath, jobPipelinePath);
        pipelineMarkdownPath = jobPipelinePath;
        appendLog(
          jobId,
          `Using pipeline Markdown artifact: ${path.basename(jobPipelinePath)}.`,
        );

        const raw = await readFile(jobPipelinePath, "utf8");
        if (raw.trim().length > 0) {
          pipelineMarkdownContent = raw;
        } else {
          appendLog(
            jobId,
            `Pipeline Markdown artifact ${path.basename(jobPipelinePath)} was empty; relying on composed layouts.`,
          );
        }
      } catch (error) {
        appendLog(
          jobId,
          `Failed to prepare pipeline Markdown artifact (${path.basename(
            pipelineMarkdownSourcePath,
          )}): ${error instanceof Error ? error.message : String(error)}. Falling back to composed layouts.`,
        );
      }
    } else {
      appendLog(
        jobId,
        "Pipeline Markdown artifact not found; relying on composed layouts.",
      );
    }

    const workspaceMarkdown =
      pipelineMarkdownContent && pipelineMarkdownContent.trim().length > 0
        ? undefined
        : await loadWorkspaceMarkdown(workspaceDir, {
            onPathsDiscovered: (paths) => {
              if (paths.length === 0) {
                appendLog(
                  jobId,
                  "No Markdown files discovered within the pipeline workspace.",
                );
                return;
              }
              const relativePaths = paths.map((filePath) =>
                path.relative(workspaceDir, filePath),
              );
              appendLog(
                jobId,
                `Discovered ${paths.length} workspace Markdown file(s): ${relativePaths.join(
                  ", ",
                )}`,
              );
            },
          });
    if (workspaceMarkdown) {
      appendLog(
        jobId,
        `Loaded pipeline Markdown artifact: ${path.basename(workspaceMarkdown.path)}.`,
      );
    }

    let layoutsByPage = await loadDolmaPageLayouts(workspaceDir);
    if (layoutsByPage.size === 0) {
      appendLog(
        jobId,
        "Warning: no layout segments were discovered within the workspace JSONL artifacts.",
      );
    }

    let pageImages = await discoverWorkspacePageImages(workspaceDir);
    if (pageImages.size > 0) {
      appendLog(
        jobId,
        `Using ${pageImages.size} pipeline-rendered page image(s) discovered in workspace.`,
      );
    } else {
      try {
        const rendered = await renderCanonicalPageImages({
          pdfPath,
          fromPage: safeFromPage,
          toPage: safeToPage,
          dpi,
          longestSide: env.olmocrTargetLongestImageDim,
        });
        pageImages = rendered.pageImages;
        fallbackRenderedPageDir = rendered.tempDir;

        if (pageImages.size > 0) {
          appendLog(
            jobId,
            `Rendered ${pageImages.size} canonical page image(s) via pdftoppm (longest side ${env.olmocrTargetLongestImageDim}px).`,
          );
        } else {
          appendLog(
            jobId,
            "Canonical page rendering produced no images; attempting to continue with available workspace artifacts.",
          );
        }
      } catch (error) {
        appendLog(
          jobId,
          `Failed to render canonical page images: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const pageImageDimensions = await loadPageImageDimensions(pageImages);

    const placeholderSourceMarkdown =
      pipelineMarkdownContent && pipelineMarkdownContent.trim().length > 0
        ? pipelineMarkdownContent
        : workspaceMarkdown?.content;

    if (placeholderSourceMarkdown) {
      const placeholderSegments = await buildPlaceholderSegments({
        markdown: placeholderSourceMarkdown,
        workspaceJsonlPath,
        pageImageDimensions,
        onLog: (message) => appendLog(jobId, message),
      });
      mergeSegmentsIntoLayouts(layoutsByPage, placeholderSegments.segmentsByPage);
      if (placeholderSegments.unmatched.length > 0) {
        appendLog(
          jobId,
          `Warning: ${placeholderSegments.unmatched.length} figure placeholder(s) could not be mapped to rendered pages.`,
        );
      }
    }

    const ensureLayout = (pageIndex: number): ParsedPageLayout => {
      const existing = layoutsByPage.get(pageIndex);
      if (existing) return existing;
      const created: ParsedPageLayout = { segments: [] };
      layoutsByPage.set(pageIndex, created);
      return created;
    };

    const documentPageCount =
      pageImages.size > 0 ? Math.max(...pageImages.keys()) + 1 : layoutsByPage.size;

    const fromIndex = safeFromPage - 1;
    const toIndex =
      typeof safeToPage === "number" && documentPageCount > 0
        ? Math.min(safeToPage - 1, documentPageCount - 1)
        : documentPageCount - 1;

    const selectedPageIndices: number[] = [];
    if (documentPageCount > 0) {
      for (let pageIndex = Math.max(0, fromIndex); pageIndex <= toIndex; pageIndex += 1) {
        selectedPageIndices.push(pageIndex);
      }
    }

    if (selectedPageIndices.length === 0 && documentPageCount > 0) {
      for (let pageIndex = 0; pageIndex < documentPageCount; pageIndex += 1) {
        selectedPageIndices.push(pageIndex);
      }
    }

    let detectorSegmentsSummary = 0;
    if (!env.enableFigureDetector) {
      appendLog(jobId, "Figure detector disabled via ENABLE_FIGURE_DETECTOR=0.");
    } else if (pageImages.size === 0) {
      appendLog(
        jobId,
        "Figure detector skipped: canonical page images were not available.",
      );
    } else {
      const detectionTargets = selectedPageIndices.filter((pageIndex) => {
        ensureLayout(pageIndex);
        return !pageHasFigureCandidates(layoutsByPage.get(pageIndex)) && pageImages.has(pageIndex);
      });

      if (detectionTargets.length === 0) {
        appendLog(
          jobId,
          "Figure detector skipped: every selected page already has figure/image segments.",
        );
      } else {
        const detectionBundles = await detectFiguresFromLayouts({
          layoutsByPage,
          pageImages,
          pageIndices: detectionTargets,
          onLog: (message) => appendLog(jobId, message),
        });

        if (detectionBundles.size > 0) {
          mergeSegmentsIntoLayouts(layoutsByPage, convertDetectionsToSegments(detectionBundles));
          detectorSegmentsSummary = [...detectionBundles.values()].reduce(
            (sum, figures) => sum + figures.length,
            0,
          );
        } else {
          appendLog(jobId, "Figure detector did not find additional figures to crop.");
        }
      }
    }

    const segmentSummary = summarizeSegmentSources(layoutsByPage);
    appendLog(
      jobId,
      `Segment sources — layout: ${segmentSummary.layout ?? 0}, placeholder: ${
        segmentSummary.placeholder ?? 0
      }, detector: ${segmentSummary.detector ?? detectorSegmentsSummary}.`,
    );

    const extractionResult = await extractFigureAssets({
      jobDir,
      layoutsByPage,
      pageImages,
      onLog: (message) => appendLog(jobId, message),
    });

    layoutsByPage = extractionResult.layoutsByPage;
    const assets = extractionResult.assets;
    const { placeholderRewrites, detectorAssets } = collectSegmentAssetMetadata(layoutsByPage);

    const filteredLayouts = new Map<number, ParsedPageLayout>();
    for (const pageIndex of selectedPageIndices) {
      filteredLayouts.set(pageIndex, ensureLayout(pageIndex));
    }

    const pipelineEstimateSource =
      pipelineMarkdownContent && pipelineMarkdownContent.trim().length > 0
        ? pipelineMarkdownContent
        : workspaceMarkdown?.content;

    const pipelineEstimatedPages =
      pipelineEstimateSource && pipelineEstimateSource.trim().length > 0
        ? Math.max(
            1,
            (pipelineEstimateSource.match(/<!--\s*PAGE BREAK:/gi)?.length ?? 0) + 1,
          )
        : 0;

    const totalPagesEstimate =
      selectedPageIndices.length > 0
        ? selectedPageIndices.length
        : Math.max(documentPageCount, pageImages.size, pipelineEstimatedPages);

    updateJob(jobId, {
      totalPages: totalPagesEstimate,
      documentTotalPages: documentPageCount,
      processedPages: 0,
    });

    appendLog(
      jobId,
      `Preparing ${selectedPageIndices.length} page(s) of ${documentPageCount} for Markdown composition.`,
    );

    const composition = composeMarkdownFromLayouts({
      layoutsByPage: filteredLayouts,
      addPageBreaks,
    });

    const hasComposedContent =
      composition.pageDetails.some(
        (detail) => detail.markdown.trim().length > 0,
      ) &&
      composition.markdown.trim().length > 0 &&
      composition.markdown.trim() !== "<!-- Document produced no content -->";

    let finalMarkdown: string | undefined;
    let finalMarkdownSourcePath: string | undefined;
    let markdownOrigin: "pipeline" | "composed" | "fallback" = "fallback";

    const shouldPreferComposedMarkdown =
      hasComposedContent && (!pipelineMarkdownContent || detectorAssets.length > 0);

    if (shouldPreferComposedMarkdown) {
      finalMarkdown = composition.markdown;
      markdownOrigin = "composed";
      if (pipelineMarkdownContent) {
        appendLog(
          jobId,
          "Detected figures require inline placement; using composed Markdown instead of pipeline output.",
        );
      }
    } else if (pipelineMarkdownContent && pipelineMarkdownPath) {
      finalMarkdown = pipelineMarkdownContent;
      finalMarkdownSourcePath = pipelineMarkdownPath;
      markdownOrigin = "pipeline";
      await writeFile(pipelineMarkdownPath, pipelineMarkdownContent, "utf8");
      appendLog(
        jobId,
        `Stored raw pipeline Markdown as ${path.basename(pipelineMarkdownPath)}.`,
      );
    } else if (hasComposedContent) {
      finalMarkdown = composition.markdown;
      markdownOrigin = "composed";
    }

    if (!finalMarkdown || finalMarkdown.trim().length === 0) {
      let fallbackResolved = false;

      if (workspaceMarkdown?.content.trim().length) {
        finalMarkdown = workspaceMarkdown.content;
        finalMarkdownSourcePath = workspaceMarkdown.path;
        markdownOrigin = "fallback";
        fallbackResolved = true;
        appendLog(
          jobId,
          `Composed layouts empty; falling back to pipeline Markdown (${path.basename(
            workspaceMarkdown.path,
          )}).`,
        );
      }

      if (!fallbackResolved) {
        const jobMarkdownPaths = await discoverMarkdownFiles(jobDir, {
          maxDepth: 2,
        });
        if (jobMarkdownPaths.length > 0) {
          const candidatePath = jobMarkdownPaths[0]!;
          const candidateContent = await readFile(candidatePath, "utf8");
          if (candidateContent.trim().length > 0) {
            finalMarkdown = candidateContent;
            finalMarkdownSourcePath = candidatePath;
            markdownOrigin = "fallback";
            fallbackResolved = true;
            appendLog(
              jobId,
              `Composed layouts empty; using Markdown from ${path.basename(candidatePath)}.`,
            );
          }
        }
      }

      if (!fallbackResolved) {
        if (hasComposedContent) {
          finalMarkdown = composition.markdown;
          markdownOrigin = "composed";
        } else {
          finalMarkdown = "<!-- Document produced no content -->";
        }
        appendLog(
          jobId,
          "Composed layouts contained no usable text and no pipeline Markdown fallback was available.",
        );
      }
    }

    finalMarkdown = finalMarkdown ?? "<!-- Document produced no content -->";

    if (placeholderRewrites.size > 0) {
      const rewritten = rewritePlaceholderReferences(finalMarkdown, placeholderRewrites);
      if (rewritten !== finalMarkdown) {
        finalMarkdown = rewritten;
        appendLog(
          jobId,
          `Replaced ${placeholderRewrites.size} placeholder image reference(s) with cropped assets.`,
        );
      }
    }

    if (markdownOrigin !== "composed" && detectorAssets.length > 0) {
      const injectionResult = injectDetectedFiguresIntoMarkdown(
        finalMarkdown,
        detectorAssets,
      );
      if (injectionResult.insertedFigureCount > 0) {
        finalMarkdown = injectionResult.markdown;
        appendLog(
          jobId,
          `Inserted ${injectionResult.insertedFigureCount} detected figure(s) into Markdown.`,
        );
      } else {
        appendLog(
          jobId,
          "Detected figures already referenced within Markdown; no insertion needed.",
        );
      }
    }

    if (finalMarkdown.trim().length === 0) {
      finalMarkdown = "<!-- Document produced no content -->";
    }

    let copiedReferencedImages = 0;
    if (finalMarkdownSourcePath) {
      const references = extractImageReferences(finalMarkdown);
      if (references.length > 0) {
        const { copied, missing, replacements } = await copyReferencedImages({
          references,
          jobDir,
          workspaceDir,
          pdfDir: path.dirname(pdfPath),
          workspaceMarkdownPath: finalMarkdownSourcePath,
          assetRootRelative: "assets",
        });
        if (copied > 0 && Object.keys(replacements).length > 0) {
          finalMarkdown = rewriteImageReferences(finalMarkdown, replacements);
        }
        copiedReferencedImages = copied;
        if (copied > 0) {
          appendLog(
            jobId,
            `Copied ${copied} referenced ${
              markdownOrigin === "pipeline" ? "pipeline" : "fallback"
            } image file(s) into assets/.`,
          );
        }
        if (missing.length > 0) {
          appendLog(
            jobId,
            `Warning: ${missing.length} ${
              markdownOrigin === "pipeline" ? "pipeline" : "fallback"
            } image(s) referenced in Markdown were not found (${missing
              .slice(0, 5)
              .join(", ")}${missing.length > 5 ? ", ..." : ""}).`,
          );
        }
      } else {
        const descriptor =
          markdownOrigin === "pipeline"
            ? `pipeline Markdown (${path.basename(finalMarkdownSourcePath)})`
            : `fallback Markdown (${path.basename(finalMarkdownSourcePath)})`;
        appendLog(jobId, `No image references detected in ${descriptor}.`);
      }
    }

    const cleanedMarkdown = cleanupMarkdown(finalMarkdown);
    const markdownPath = path.join(jobDir, "book.md");
    await writeFile(markdownPath, cleanedMarkdown, "utf8");

    const totalCroppedAssets = assets.length;

    if (markdownOrigin === "pipeline") {
      appendLog(
        jobId,
        `Saved pipeline Markdown output, copied ${copiedReferencedImages} referenced image(s), and detected ${totalCroppedAssets} cropped asset(s).`,
      );
    } else if (markdownOrigin === "fallback") {
      const sourceName = finalMarkdownSourcePath
        ? path.basename(finalMarkdownSourcePath)
        : "fallback source";
      const copyFragment =
        copiedReferencedImages > 0
          ? `, copied ${copiedReferencedImages} referenced image(s)`
          : "";
      appendLog(
        jobId,
        `Saved fallback Markdown from ${sourceName}${copyFragment}, and detected ${totalCroppedAssets} cropped asset(s).`,
      );
    } else {
      appendLog(
        jobId,
        `Saved composed Markdown and detected ${totalCroppedAssets} cropped asset(s).`,
      );
    }

    let hasAzw3 = false;
    let azw3Path: string | undefined;

    if (generateAzw3 || env.generateAzw3) {
      appendLog(jobId, "Attempting AZW3 generation via ebook-convert...");
      try {
        azw3Path = await convertMarkdownToAzw3(
          markdownPath,
          jobDir,
          originalFilename,
        );
        hasAzw3 = true;
        appendLog(jobId, "AZW3 generated successfully.");
      } catch (error) {
        appendLog(
          jobId,
          `AZW3 generation skipped: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    const processedPages =
      selectedPageIndices.length > 0
        ? selectedPageIndices.length
        : Math.max(
            composition?.pageDetails.length ?? 0,
            pageImages.size,
            pipelineEstimatedPages,
            cleanedMarkdown.trim().length > 0 ? 1 : 0,
          );

    completeJob(jobId, {
      processedPages,
      totalPages: processedPages,
      documentTotalPages: documentPageCount,
      markdownPath,
      hasAzw3,
      azw3Path,
      runtimeMs: Date.now() - jobStart,
    });

    appendLog(jobId, "Job completed successfully.");
  } catch (error) {
    pipelineLogger.flush();
    console.error(`[OCR job ${jobId}]`, error);
    if (error instanceof PipelineAbortError) {
      setJobError(jobId, error.message);
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    setJobError(jobId, message);
  } finally {
    await cleanupArtifacts(jobId, pdfPath, fallbackRenderedPageDir);
  }
};

export const POST = async (request: NextRequest) => {
  const formData = await request.formData();

  const file = formData.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json(
      { error: "Missing PDF file in upload payload." },
      { status: 400 },
    );
  }

  if (!isModelChoice(formData.get("model"))) {
    return NextResponse.json(
      { error: "Invalid or missing OCR model." },
      { status: 400 },
    );
  }

  const model = formData.get("model") as ModelChoice;
  const rawFromPage = formData.get("fromPage");
  const fromPage =
    rawFromPage && String(rawFromPage).trim() !== ""
      ? parsePositiveInt(rawFromPage, 1)
      : 1;

  const rawToPage = formData.get("toPage");
  const hasToPage =
    rawToPage !== null && String(rawToPage).trim().length > 0;
  const toPage = hasToPage
    ? parsePositiveInt(rawToPage, Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER;
  const dpiInput = parsePositiveInt(formData.get("dpi"), 300);
  const dpi = Math.min(Math.max(dpiInput, 72), 600);
  const addPageBreaks = parseBoolean(formData.get("addPageBreaks"));
  const generateAzw3Request = parseBoolean(formData.get("generateAzw3"));
  const legacyEpubRequest = parseBoolean(formData.get("generateEpub"));

  const shouldGenerateAzw3 =
    generateAzw3Request || legacyEpubRequest || env.generateAzw3;

  const arrayBuffer = await file.arrayBuffer();
  const pdfBuffer = Buffer.from(arrayBuffer);
  const originalFilename = file.name || "document.pdf";

  const jobId = randomUUID();
  const jobDir = path.join(env.jobsRoot, jobId);
  await mkdir(jobDir, { recursive: true });

  const pdfPath = path.join(jobDir, "input.pdf");
  await writeFile(pdfPath, pdfBuffer);

  const job = createJob({
    id: jobId,
    model,
    originalFilename,
    jobDir,
    fromPage,
    toPage: hasToPage ? toPage : undefined,
    dpi,
    addPageBreaks,
    generateAzw3: shouldGenerateAzw3,
  });

  appendLog(
    job.id,
    `Received PDF "${originalFilename}" (${(pdfBuffer.length / 1_048_576).toFixed(2)} MB).`,
  );

  void processJob({
    jobId: job.id,
    pdfPath,
    jobDir,
    fromPage,
    toPage: hasToPage ? toPage : undefined,
    dpi,
    addPageBreaks,
    generateAzw3: shouldGenerateAzw3,
    originalFilename,
  });

  return NextResponse.json(
    {
      jobId: job.id,
      status: job.status,
    },
    { status: 202 },
  );
};


