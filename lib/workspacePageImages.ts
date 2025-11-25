import { readdir } from "node:fs/promises";
import path from "node:path";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp"]);

const listImageFiles = async (
  directory: string,
  depth = 0,
  maxDepth = 3,
): Promise<string[]> => {
  if (depth > maxDepth) return [];

  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const discovered: string[] = [];

  for (const entry of entries) {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const nested = await listImageFiles(absolutePath, depth + 1, maxDepth);
      if (nested.length > 0) {
        discovered.push(...nested);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (IMAGE_EXTENSIONS.has(ext)) {
        discovered.push(absolutePath);
      }
    }
  }

  return discovered;
};

const inferPageIndexFromFilename = (filePath: string): number | undefined => {
  const fileName = path.basename(filePath).toLowerCase();
  const match = fileName.match(/page[\s_-]*0*(\d+)/);
  if (match && match[1]) {
    const parsed = Number.parseInt(match[1], 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed - 1;
    }
  }

  const numericMatch = fileName.match(/(\d{3,})/g);
  if (numericMatch && numericMatch.length > 0) {
    const parsed = Number.parseInt(numericMatch[numericMatch.length - 1]!, 10);
    if (Number.isFinite(parsed)) {
      return parsed > 0 ? parsed - 1 : parsed;
    }
  }
  return undefined;
};

export const discoverWorkspacePageImages = async (
  workspaceDir: string,
): Promise<Map<number, string>> => {
  let rootEntries;
  try {
    rootEntries = await readdir(workspaceDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return new Map();
    }
    throw error;
  }

  const candidateDirs = new Set<string>();
  const prioritizedNames = new Set([
    "images",
    "renders",
    "rendered_pages",
    "renderedpages",
    "page_images",
  ]);

  for (const entry of rootEntries) {
    if (!entry.isDirectory()) continue;
    const lower = entry.name.toLowerCase();
    if (prioritizedNames.has(lower) || lower.includes("image") || lower.includes("render")) {
      candidateDirs.add(path.join(workspaceDir, entry.name));
    }
  }

  if (candidateDirs.size === 0) {
    candidateDirs.add(workspaceDir);
  }

  const imageFiles: string[] = [];
  for (const dir of candidateDirs) {
    const discovered = await listImageFiles(dir);
    if (discovered.length > 0) {
      imageFiles.push(...discovered);
    }
  }

  imageFiles.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  const entries = imageFiles.map((absolutePath) => ({
    absolutePath,
    pageIndex: inferPageIndexFromFilename(absolutePath),
  }));

  const pageMap = new Map<number, string>();

  for (const entry of entries) {
    if (entry.pageIndex === undefined) {
      continue;
    }
    if (!pageMap.has(entry.pageIndex)) {
      pageMap.set(entry.pageIndex, entry.absolutePath);
    }
  }

  let fallbackIndex = 0;
  for (const entry of entries) {
    if (entry.pageIndex !== undefined) continue;
    while (pageMap.has(fallbackIndex)) {
      fallbackIndex += 1;
    }
    pageMap.set(fallbackIndex, entry.absolutePath);
    fallbackIndex += 1;
  }

  return pageMap;
};


