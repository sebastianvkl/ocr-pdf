import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { env } from "@/lib/env";

export interface RunVisionBlockExtractorOptions {
  workspaceDir: string;
  pageImages: Map<number, string>;
  pageIndices: number[];
  signal?: AbortSignal;
  onLog?: (message: string) => void;
}

export interface RunVisionBlockExtractorResult {
  blocksPath: string;
  imagesDir: string;
}

const buildManifestContent = (
  pageImages: Map<number, string>,
  pageIndices: number[],
): string => {
  const entries = pageIndices
    .filter((pageIndex) => pageImages.has(pageIndex))
    .map((pageIndex) => ({
      page_index: pageIndex,
      image_path: pageImages.get(pageIndex)!,
    }));

  return JSON.stringify({ pages: entries }, null, 2);
};

const resolveScriptPath = (): string => {
  return path.resolve(process.cwd(), "lib", "olmocr", "vision_blocks.py");
};

export const runVisionBlockExtractor = async (
  options: RunVisionBlockExtractorOptions,
): Promise<RunVisionBlockExtractorResult | null> => {
  const { workspaceDir, pageImages, pageIndices, signal, onLog } = options;

  if (pageIndices.length === 0 || pageImages.size === 0) {
    return null;
  }

  const scriptPath = resolveScriptPath();
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "vision-pages-"));
  const manifestPath = path.join(tempDir, "pages.json");
  await writeFile(manifestPath, buildManifestContent(pageImages, pageIndices), "utf8");

  const outputDir = path.join(workspaceDir, "vision");
  const imagesDir = path.join(outputDir, "images");
  const blocksPath = path.join(outputDir, "blocks.jsonl");

  const args = [
    scriptPath,
    "--workspace",
    workspaceDir,
    "--page-manifest",
    manifestPath,
    "--output",
    blocksPath,
    "--images-dir",
    imagesDir,
    "--server",
    env.deepinfraBaseUrl,
    "--api-key",
    env.deepinfraApiKey,
    "--model",
    env.visionModel,
  ];

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(env.olmocrPythonBin, args, {
        env: {
          ...process.env,
          PYTHONUNBUFFERED: "1",
        },
      });

      let stderrBuffer = "";

      const handleAbort = () => {
        child.kill("SIGTERM");
        reject(new Error("Vision block extractor aborted."));
      };

      if (signal) {
        signal.addEventListener("abort", handleAbort, { once: true });
      }

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        onLog?.(chunk.toString());
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => {
        const text = chunk.toString();
        stderrBuffer += text;
        onLog?.(text);
      });

      child.on("error", (error) => {
        if (signal) {
          signal.removeEventListener("abort", handleAbort);
        }
        reject(error);
      });

      child.on("close", (code) => {
        if (signal) {
          signal.removeEventListener("abort", handleAbort);
        }
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new Error(
            stderrBuffer
              ? `Vision block extractor exited with code ${code}: ${stderrBuffer.trim()}`
              : `Vision block extractor exited with code ${code}.`,
          ),
        );
      });
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }

  return {
    blocksPath,
    imagesDir,
  };
};


