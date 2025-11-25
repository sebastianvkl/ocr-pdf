import { NextResponse } from "next/server";

import { getLogTail, getJob } from "@/lib/jobStore";
import { getModelName } from "@/lib/ocrClient";

export const runtime = "nodejs";

export const GET = async (
  _request: Request,
  context: { params: Promise<{ id: string }> },
) => {
  const { id } = await context.params;

  const job = getJob(id);
  if (!job) {
    return NextResponse.json(
      { error: `Job ${id} not found` },
      { status: 404 },
    );
  }

    const responseBody = {
      id: job.id,
      status: job.status,
      model: job.model,
      modelLabel: getModelName(job.model),
      originalFilename: job.originalFilename,
      totalPages: job.totalPages,
      documentTotalPages: job.documentTotalPages,
      processedPages: job.processedPages,
      fromPage: job.fromPage,
      toPage: job.toPage,
      dpi: job.dpi,
      addPageBreaks: job.addPageBreaks,
      generateAzw3: job.generateAzw3,
      hasAzw3: job.hasAzw3,
      markdownReady: Boolean(job.markdownPath),
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      completedAt: job.completedAt,
      runtimeMs: job.runtimeMs,
      errorMessage: job.errorMessage,
      logs: getLogTail(job, 50),
    };

  return NextResponse.json(responseBody);
};
