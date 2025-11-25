import { NextResponse } from "next/server";

import { PassThrough, Readable } from "node:stream";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import archiver from "archiver";

import { getJob } from "@/lib/jobStore";

export const runtime = "nodejs";

const directoryExists = async (directoryPath: string): Promise<boolean> => {
  try {
    const stats = await stat(directoryPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
};

export const GET = async (
  _request: Request,
  context: { params: Promise<{ id: string }> },
) => {
  const { id } = await context.params;

  const job = getJob(id);
  if (!job || !job.markdownPath) {
    return NextResponse.json(
      { error: "Markdown output not available for this job." },
      { status: 404 },
    );
  }

  const assetsDir = path.join(job.jobDir, "assets");
  const imagesDir = path.join(job.jobDir, "images");
  const hasAssets = await directoryExists(assetsDir);
  const hasImages = await directoryExists(imagesDir);

  if (!hasAssets && !hasImages) {
    const fileBuffer = await readFile(job.markdownPath);
    const filename = path.basename(job.markdownPath);

    return new NextResponse(fileBuffer, {
      headers: {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  }

  const archiveStream = archiver("zip", { zlib: { level: 9 } });
  const passthrough = new PassThrough();
  archiveStream.on("error", (error) => {
    passthrough.destroy(error);
  });

  archiveStream.file(job.markdownPath, {
    name: path.basename(job.markdownPath),
  });

  if (hasAssets) {
    archiveStream.directory(assetsDir, "assets");
  }

  if (hasImages) {
    archiveStream.directory(imagesDir, "images");
  }

  archiveStream.pipe(passthrough);
  void archiveStream.finalize();

  const zipFilename = `${path.parse(job.markdownPath).name || "book"}-with-assets.zip`;

  return new NextResponse(Readable.toWeb(passthrough) as unknown as ReadableStream, {
    headers: {
      "Content-Type": "application/zip",
      "Content-Disposition": `attachment; filename="${zipFilename}"`,
      "Cache-Control": "no-store",
    },
  });
};




