// lib/pdfToImages.ts

import { execFile } from "child_process";
import fs from "fs/promises";
import path from "path";
import os from "os";

export interface PdfToImagesOptions {
  fromPage?: number;
  toPage?: number;
  dpi?: number;
  longestSide?: number;
}

/**
 * Uses `pdftoppm` (Poppler) to render a PDF into PNG pages.
 * Returns a sorted list of PNG file paths and the total number of pages rendered.
 */
export async function pdfToPngPages(
  pdfPath: string,
  options: PdfToImagesOptions = {},
): Promise<{ pageFiles: string[]; totalPages: number; tempDir: string }> {
  const { fromPage, toPage, dpi = 300, longestSide } = options;

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pdf-pages-"));
  const prefix = path.join(tmpDir, "page");

  const args = ["-png"];

  if (typeof longestSide === "number" && Number.isFinite(longestSide) && longestSide > 0) {
    args.push("-scale-to", String(Math.floor(longestSide)));
  }

  if (dpi > 0) {
    args.push("-r", String(dpi));
  }

  args.push(pdfPath, prefix);

  if (fromPage != null) args.push("-f", String(fromPage));
  if (toPage != null) args.push("-l", String(toPage));

  await new Promise<void>((resolve, reject) => {
    execFile("pdftoppm", args, (err) => {
      if (err) return reject(err);
      resolve();
    });
  });

  const files = await fs.readdir(tmpDir);
  const pngs = files
    .filter((f) => f.startsWith("page-") && f.endsWith(".png"))
    .map((f) => path.join(tmpDir, f))
    .sort();

  return {
    pageFiles: pngs,
    totalPages: pngs.length,
    tempDir: tmpDir,
  };
}

