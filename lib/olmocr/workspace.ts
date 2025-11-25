import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

const collectFilesWithExtensions = async (
  directory: string,
  extensions: string[],
  depth = 0,
  maxDepth = 6,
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
  const normalized = extensions.map((ext) => ext.toLowerCase());

  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isFile()) {
      const lowerName = entry.name.toLowerCase();
      if (normalized.some((ext) => lowerName.endsWith(ext))) {
        files.push(entryPath);
      }
      continue;
    }

    if (entry.isDirectory() && depth < maxDepth) {
      const nested = await collectFilesWithExtensions(
        entryPath,
        normalized,
        depth + 1,
        maxDepth,
      );
      if (nested.length > 0) {
        files.push(...nested);
      }
    }
  }

  return files.sort((a, b) => a.localeCompare(b));
};

export const discoverMarkdownFiles = async (
  directory: string,
  options?: { maxDepth?: number },
): Promise<string[]> => {
  return collectFilesWithExtensions(
    directory,
    [".md", ".markdown"],
    0,
    options?.maxDepth ?? 6,
  );
};

export interface WorkspaceMarkdownFile {
  path: string;
  content: string;
}

export const loadWorkspaceMarkdown = async (
  workspaceDir: string,
  options?: { onPathsDiscovered?: (paths: string[]) => void },
): Promise<WorkspaceMarkdownFile | undefined> => {
  const markdownFiles = await discoverMarkdownFiles(workspaceDir, {
    maxDepth: 6,
  });
  options?.onPathsDiscovered?.(markdownFiles);

  if (markdownFiles.length === 0) {
    return undefined;
  }

  for (const filePath of markdownFiles) {
    const raw = await readFile(filePath, "utf8");
    if (raw.trim().length > 0) {
      return {
        path: filePath,
        content: raw,
      };
    }
  }

  const fallbackPath = markdownFiles[0]!;
  return {
    path: fallbackPath,
    content: await readFile(fallbackPath, "utf8"),
  };
};

