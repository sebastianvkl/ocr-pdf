import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";

import { env } from "@/lib/env";

export class PipelineAbortError extends Error {
  constructor() {
    super("olmocr pipeline invocation aborted.");
    this.name = "PipelineAbortError";
  }
}

export type PipelineLogStream = "stdout" | "stderr";

export interface RunOlmocrPipelineOptions {
  /**
   * Absolute path to the workspace directory that olmOCR will populate.
   * The directory is created if it does not already exist.
   */
  workspaceDir: string;
  /**
   * Absolute path to the PDF that should be ingested by the pipeline.
   */
  pdfPath: string;
  /**
   * Optional log handler invoked for every chunk written to stdout/stderr.
   */
  onLog?: (stream: PipelineLogStream, message: string) => void;
  /**
   * Abort signal for cancelling a running pipeline invocation.
   */
  signal?: AbortSignal;
}

const buildPipelineArgs = (
  workspaceDir: string,
  pdfPath: string,
): string[] => [
  "-m",
  "olmocr.pipeline",
  workspaceDir,
  "--markdown",
  "--server",
  env.deepinfraBaseUrl,
  "--api_key",
  env.deepinfraApiKey,
  "--model",
  env.olmocrModel,
  "--pdfs",
  pdfPath,
  "--target_longest_image_dim",
  env.olmocrTargetLongestImageDim.toString(10),
  "--pages_per_group",
  env.olmocrPagesPerGroup.toString(10),
];

export const runOlmocrPipeline = async (
  options: RunOlmocrPipelineOptions,
): Promise<void> => {
  const { workspaceDir, pdfPath, onLog, signal } = options;

  if (signal?.aborted) {
    throw new PipelineAbortError();
  }

  await mkdir(workspaceDir, { recursive: true });

  await new Promise<void>((resolve, reject) => {
    const args = buildPipelineArgs(workspaceDir, pdfPath);

    const child = spawn(env.olmocrPythonBin, args, {
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
      },
    });

    let stderrBuffer = "";

    const handleAbort = () => {
      child.kill("SIGTERM");
      reject(new PipelineAbortError());
    };

    if (signal) {
      signal.addEventListener("abort", handleAbort, { once: true });
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      onLog?.("stdout", chunk);
    });

    child.stderr?.on("data", (chunk: string) => {
      stderrBuffer += chunk;
      onLog?.("stderr", chunk);
    });

    child.on("error", (error) => {
      if (signal) {
        signal.removeEventListener("abort", handleAbort);
      }

      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        reject(
          new Error(
            `Unable to locate Python executable "${env.olmocrPythonBin}". Set OLMOCR_PYTHON_BIN to a valid interpreter.`,
          ),
        );
        return;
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

      const stderr = stderrBuffer.trim();
      const message =
        stderr.length > 0
          ? `olmocr.pipeline exited with code ${code}. stderr:\n${stderr}`
          : `olmocr.pipeline exited with code ${code}.`;
      reject(new Error(message));
    });
  });
};

