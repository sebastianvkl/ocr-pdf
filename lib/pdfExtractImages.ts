import { execFile } from "node:child_process";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";

const MAX_BUFFER = 10 * 1024 * 1024;

interface ImageListEntry {
  page: number;
  order: number;
  width?: number;
  height?: number;
}

export interface PageImageAsset {
  page: number;
  orderWithinPage: number;
  fileName: string;
  absolutePath: string;
  relativePath: string;
  width?: number;
  height?: number;
}

export interface ExtractPdfImagesOptions {
  jobDir: string;
  fromPage?: number;
  toPage?: number;
}

export interface ExtractPdfImagesResult {
  imagesByPage: Map<number, PageImageAsset[]>;
  totalImages: number;
  imagesDir: string;
}

const toPosix = (value: string): string => value.split(path.sep).join("/");

const execFileAsync = async (
  file: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { encoding: "utf8", maxBuffer: MAX_BUFFER },
      (error, stdout, stderr) => {
        if (error) {
          const enrichedError = error as NodeJS.ErrnoException & {
            stdout?: string;
            stderr?: string;
          };
          enrichedError.stdout = stdout;
          enrichedError.stderr = stderr;
          reject(enrichedError);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

const handlePdfImagesError = (error: unknown): never => {
  if (
    error &&
    typeof error === "object" &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  ) {
    throw new Error(
      "pdfimages not found on PATH. Install Poppler to enable image extraction.",
    );
  }

  const err = error as NodeJS.ErrnoException & { stderr?: string };
  const stderr = err?.stderr?.trim();

  throw new Error(
    stderr && stderr.length > 0
      ? `pdfimages failed: ${stderr}`
      : err?.message ?? "pdfimages failed unexpectedly.",
  );
};

const parseImageList = (output: string): ImageListEntry[] => {
  const lines = output.split(/\r?\n/);
  const entries: ImageListEntry[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("page")) continue;
    if (/^-{2,}$/.test(line)) continue;

    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;

    const page = Number.parseInt(parts[0] ?? "", 10);
    const order = Number.parseInt(parts[1] ?? "", 10);
    if (!Number.isFinite(page) || !Number.isFinite(order)) continue;

    const widthRaw = parts[3];
    const heightRaw = parts[4];

    const parsedWidth =
      widthRaw && widthRaw.length > 0 ? Number.parseInt(widthRaw, 10) : undefined;
    const parsedHeight =
      heightRaw && heightRaw.length > 0 ? Number.parseInt(heightRaw, 10) : undefined;

    const width =
      typeof parsedWidth === "number" && Number.isFinite(parsedWidth)
        ? parsedWidth
        : undefined;
    const height =
      typeof parsedHeight === "number" && Number.isFinite(parsedHeight)
        ? parsedHeight
        : undefined;

    entries.push({
      page,
      order,
      width,
      height,
    });
  }

  return entries.sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    return a.order - b.order;
  });
};

const buildPageArgs = (options: ExtractPdfImagesOptions): string[] => {
  const args: string[] = [];
  if (options.fromPage != null) {
    args.push("-f", String(options.fromPage));
  }
  if (options.toPage != null) {
    args.push("-l", String(options.toPage));
  }
  return args;
};

const mapImagesToEntries = async (
  entries: ImageListEntry[],
  imagesDir: string,
  jobDir: string,
): Promise<Map<number, PageImageAsset[]>> => {
  const files = await readdir(imagesDir);
  const imageFiles = files
    .filter((file) => file.toLowerCase().endsWith(".png"))
    .sort();

  const imagesByPage = new Map<number, PageImageAsset[]>();

  const pairCount = Math.min(entries.length, imageFiles.length);

  for (let index = 0; index < pairCount; index += 1) {
    const entry = entries[index];
    const fileName = imageFiles[index];
    const absolutePath = path.join(imagesDir, fileName);
    const relativePath = toPosix(path.relative(jobDir, absolutePath));

    const bucket = imagesByPage.get(entry.page) ?? [];
    bucket.push({
      page: entry.page,
      orderWithinPage: bucket.length,
      fileName,
      absolutePath,
      relativePath,
      width: entry.width,
      height: entry.height,
    });
    imagesByPage.set(entry.page, bucket);
  }

  return imagesByPage;
};

export const extractPdfImages = async (
  pdfPath: string,
  options: ExtractPdfImagesOptions,
): Promise<ExtractPdfImagesResult> => {
  const { jobDir } = options;
  const imagesDir = path.join(jobDir, "images");
  await mkdir(imagesDir, { recursive: true });

  const pageArgs = buildPageArgs(options);

  const listArgs = [...pageArgs, "-list", pdfPath];
  let listStdout: string;
  try {
    ({ stdout: listStdout } = await execFileAsync("pdfimages", listArgs));
  } catch (error) {
    handlePdfImagesError(error);
  }
  const entries = parseImageList(listStdout);

  if (entries.length === 0) {
    return {
      imagesByPage: new Map(),
      totalImages: 0,
      imagesDir,
    };
  }

  const extractArgs = [...pageArgs, "-png", pdfPath, path.join(imagesDir, "page")];
  try {
    await execFileAsync("pdfimages", extractArgs);
  } catch (error) {
    handlePdfImagesError(error);
  }

  const imagesByPage = await mapImagesToEntries(entries, imagesDir, jobDir);

  return {
    imagesByPage,
    totalImages: entries.length,
    imagesDir,
  };
};


