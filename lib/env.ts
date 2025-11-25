import os from "node:os";
import path from "node:path";

const boolFromEnv = (
  value: string | undefined,
  defaultValue = false,
): boolean => {
  if (value === undefined) {
    return defaultValue;
  }
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
};

const expandPath = (input: string): string => {
  const tildeExpanded = input.replace(/^~(?=$|\/)/, os.homedir());
  const envExpanded = tildeExpanded.replace(
    /\$([A-Z_][A-Z0-9_]*)|\${([A-Z_][A-Z0-9_]*)}/g,
    (_, var1, var2) => {
      const key = (var1 ?? var2) as string;
      return process.env[key] ?? "";
    },
  );
  return path.isAbsolute(envExpanded)
    ? envExpanded
    : path.resolve(process.cwd(), envExpanded);
};

const getRequiredEnv = (key: string): string => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
};

const getPositiveIntegerEnv = (
  key: string,
  defaultValue: number,
): number => {
  const value = process.env[key];
  if (value === undefined) {
    return defaultValue;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(
      `Environment variable ${key} must be a positive integer. Received "${value}".`,
    );
  }
  return parsed;
};

export const env = {
  /**
   * API key for DeepInfra/OpenAI-compatible OCR requests.
   */
  get deepinfraApiKey(): string {
    return getRequiredEnv("DEEPINFRA_API_KEY");
  },
  /**
   * Base URL for the OCR API (e.g. https://api.deepinfra.com/v1/openai).
   */
  get deepinfraBaseUrl(): string {
    return getRequiredEnv("DEEPINFRA_BASE_URL");
  },
  /**
   * Root directory for storing temporary OCR job artifacts.
   * Defaults to /tmp/ocr-jobs to avoid polluting the repo.
   */
  get jobsRoot(): string {
    const rawPath = process.env.JOBS_ROOT ?? "/tmp/ocr-jobs";
    return expandPath(rawPath);
  },
  /**
   * Whether to attempt AZW3 generation when the tooling is available.
   * Supports legacy GENERATE_EPUB env for backwards compatibility.
   */
  get generateAzw3(): boolean {
    const primary = boolFromEnv(process.env.GENERATE_AZW3);
    if (primary) return true;
    return boolFromEnv(process.env.GENERATE_EPUB);
  },
  /**
   * Python executable used to invoke the olmocr pipeline.
   */
  get olmocrPythonBin(): string {
    return process.env.OLMOCR_PYTHON_BIN ?? "python3";
  },
  /**
   * Model identifier passed to the olmocr pipeline.
   */
  get olmocrModel(): string {
    return process.env.OLMOCR_MODEL ?? "allenai/olmOCR-2-7B-1025";
  },
  /**
   * Maximum longest side (in pixels) for rendered PDF pages.
   */
  get olmocrTargetLongestImageDim(): number {
    return getPositiveIntegerEnv("OLMOCR_TARGET_LONGEST_IMAGE_DIM", 1600);
  },
  /**
   * Whether the heuristic figure detector should run on pages without assets.
   */
  get enableFigureDetector(): boolean {
    return boolFromEnv(process.env.ENABLE_FIGURE_DETECTOR, true);
  },
  /**
   * Whether to invoke the DeepInfra vision block extractor.
   */
  get enableVisionBlocks(): boolean {
    return boolFromEnv(process.env.ENABLE_VISION_BLOCKS, true);
  },
  /**
   * Vision model identifier used for layout/figure detection.
   */
  get visionModel(): string {
    return process.env.VISION_MODEL ?? "Qwen/Qwen2.5-VL-32B-Instruct";
  },
  /**
   * Number of pages per work item batch for the olmocr pipeline.
   */
  get olmocrPagesPerGroup(): number {
    return getPositiveIntegerEnv("OLMOCR_PAGES_PER_GROUP", 8);
  },
};



