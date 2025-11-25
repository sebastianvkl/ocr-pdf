import { NextResponse } from "next/server";

import { readFile } from "node:fs/promises";
import path from "node:path";

import { getJob } from "@/lib/jobStore";

export const runtime = "nodejs";

export const GET = async (
  _request: Request,
  context: { params: Promise<{ id: string }> },
) => {
  const { id } = await context.params;

  const job = getJob(id);
  if (!job || !job.azw3Path || !job.hasAzw3) {
    return NextResponse.json(
      { error: "AZW3 output not available for this job." },
      { status: 404 },
    );
  }

  const fileBuffer = await readFile(job.azw3Path);
  const filename = path.basename(job.azw3Path);

  return new NextResponse(fileBuffer, {
    headers: {
      "Content-Type": "application/vnd.amazon.ebook",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
};


