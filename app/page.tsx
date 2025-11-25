'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { JobLogEntry, JobStatus, ModelChoice } from "@/lib/types";

const DEFAULT_MODEL: ModelChoice = "olmocr";
const MODEL_LABEL = "olmOCR-2 (better structure, books)";
const MODEL_HELPER =
  "Best for long-form books with complex structure. Preserves hierarchy faithfully.";

interface JobStatusResponse {
  id: string;
  status: JobStatus;
  model: ModelChoice;
  modelLabel: string;
  originalFilename: string;
  totalPages: number;
  documentTotalPages: number;
  processedPages: number;
  fromPage?: number;
  toPage?: number;
  dpi: number;
  addPageBreaks: boolean;
  generateAzw3: boolean;
  hasAzw3: boolean;
  markdownReady: boolean;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  runtimeMs?: number;
  errorMessage?: string;
  logs: JobLogEntry[];
}

const formatRuntime = (runtimeMs?: number) => {
  if (!runtimeMs) return null;
  const seconds = Math.round(runtimeMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return remaining ? `${minutes}m ${remaining}s` : `${minutes}m`;
};

const formatTimestamp = (timestamp: number) =>
  new Date(timestamp).toLocaleTimeString();

const bytesToMegabytes = (bytes: number) => (bytes / 1_048_576).toFixed(2);

export default function HomePage() {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [fromPage, setFromPage] = useState<string>("");
  const [toPage, setToPage] = useState<string>("");
  const [dpi, setDpi] = useState<number>(300);
  const [addPageBreaks, setAddPageBreaks] = useState<boolean>(false);
  const [generateAzw3, setGenerateAzw3] = useState<boolean>(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [jobStatus, setJobStatus] = useState<JobStatusResponse | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const isJobActive = jobStatus
    ? jobStatus.status === "pending" || jobStatus.status === "running"
    : false;

  const canSubmit = selectedFile && !isSubmitting && !isJobActive;

  const handleFileSelection = useCallback((file: File | null) => {
    if (!file) {
      setSelectedFile(null);
      return;
    }

    const isPdf =
      file.type === "application/pdf" ||
      file.name.toLowerCase().endsWith(".pdf");

    if (!isPdf) {
      setError("Only PDF files are supported.");
      setSelectedFile(null);
      return;
    }

    setError(null);
    setSelectedFile(file);
  }, []);

  const handleFileInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0] ?? null;
      handleFileSelection(file);
    },
    [handleFileSelection],
  );

  const handleDrop = useCallback(
    (event: React.DragEvent<HTMLLabelElement>) => {
      event.preventDefault();
      setIsDragging(false);
      const file = event.dataTransfer.files?.[0];
      handleFileSelection(file ?? null);
    },
    [handleFileSelection],
  );

  const handleDragOver = useCallback((event: React.DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback(() => setIsDragging(false), []);

  useEffect(() => {
    if (!jobId) {
      return;
    }

    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;

    const poll = async () => {
      try {
        const response = await fetch(`/api/job/${jobId}`);
        if (!response.ok) {
          throw new Error(`Failed to fetch job status (${response.status}).`);
        }
        const data = (await response.json()) as JobStatusResponse;
        if (!cancelled) {
          setJobStatus(data);
          if (data.status === "completed" || data.status === "error") {
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
          }
        }
      } catch (pollError) {
        if (!cancelled) {
          console.error(pollError);
          setError(
            pollError instanceof Error
              ? pollError.message
              : "Failed to poll job status.",
          );
        }
      }
    };

    void poll();
    timer = setInterval(poll, 3000);

    return () => {
      cancelled = true;
      if (timer) {
        clearInterval(timer);
      }
    };
  }, [jobId]);

  const progressPercent = useMemo(() => {
    if (!jobStatus) return 0;
    if (jobStatus.totalPages === 0) {
      return jobStatus.status === "completed" ? 100 : 0;
    }
    return Math.min(
      100,
      Math.round((jobStatus.processedPages / jobStatus.totalPages) * 100),
    );
  }, [jobStatus]);

  const pageProgressLabel = useMemo(() => {
    if (!jobStatus) return "Waiting to start";
    if (jobStatus.totalPages === 0) {
      return jobStatus.status === "completed"
        ? "Completed"
        : "Preparing pages...";
    }
    if (jobStatus.status === "error") {
      return `Error after page ${jobStatus.processedPages} of ${jobStatus.totalPages}`;
    }
    if (jobStatus.status === "completed") {
      return `Page ${jobStatus.totalPages} of ${jobStatus.totalPages}`;
    }
    const nextPage = Math.min(
      jobStatus.processedPages + 1,
      jobStatus.totalPages,
    );
    return `Page ${nextPage} of ${jobStatus.totalPages}`;
  }, [jobStatus]);

  const logs = jobStatus?.logs ?? [];

  const handleSubmit = useCallback(
    async (event: React.FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      if (!selectedFile) {
        setError("Select a PDF before starting OCR.");
        return;
      }

      const parsedFrom = fromPage.trim()
        ? Number.parseInt(fromPage.trim(), 10)
        : null;
      const parsedTo = toPage.trim()
        ? Number.parseInt(toPage.trim(), 10)
        : null;

      if (
        (parsedFrom !== null && Number.isNaN(parsedFrom)) ||
        (parsedTo !== null && Number.isNaN(parsedTo))
      ) {
        setError("Page range must contain valid numbers.");
        return;
      }

      if (parsedFrom !== null && parsedFrom < 1) {
        setError("From page must be at least 1.");
        return;
      }

      if (parsedTo !== null && parsedTo < 1) {
        setError("To page must be at least 1.");
        return;
      }

      if (
        parsedFrom !== null &&
        parsedTo !== null &&
        parsedTo < parsedFrom
      ) {
        setError("To page must be greater than or equal to from page.");
        return;
      }

      if (Number.isNaN(dpi) || dpi < 72 || dpi > 600) {
        setError("DPI must be between 72 and 600.");
        return;
      }

      setIsSubmitting(true);
      setError(null);
      setJobStatus(null);

      try {
        const formData = new FormData();
        formData.append("file", selectedFile);
        formData.append("model", DEFAULT_MODEL);
        if (parsedFrom !== null) {
          formData.append("fromPage", parsedFrom.toString());
        }
        if (parsedTo !== null) {
          formData.append("toPage", parsedTo.toString());
        }
        formData.append("dpi", dpi.toString());
        if (addPageBreaks) {
          formData.append("addPageBreaks", "true");
        }
        if (generateAzw3) {
          formData.append("generateAzw3", "true");
        }

        const response = await fetch("/api/ocr", {
          method: "POST",
          body: formData,
        });

        if (!response.ok) {
          const detail = await response.json().catch(() => ({}));
          throw new Error(detail.error ?? "OCR job failed to start.");
        }

        const data = (await response.json()) as { jobId: string; status: JobStatus };
        setJobId(data.jobId);
      } catch (submitError) {
        setError(
          submitError instanceof Error
            ? submitError.message
            : "Unable to start OCR job.",
        );
        setJobId(null);
        setJobStatus(null);
      } finally {
        setIsSubmitting(false);
      }
    },
    [
      addPageBreaks,
      dpi,
      fromPage,
      generateAzw3,
      selectedFile,
      toPage,
    ],
  );

  const startNewJob = useCallback(() => {
    setSelectedFile(null);
    setJobId(null);
    setJobStatus(null);
    setError(null);
    setFromPage("");
    setToPage("");
    setAddPageBreaks(false);
    setGenerateAzw3(false);
  }, []);

  return (
    <div className="min-h-screen bg-slate-950/95 bg-[radial-gradient(circle_at_top,#1f2937,#020617)] px-4 py-12 text-slate-100">
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6">
        <header className="text-center">
          <h1 className="text-4xl font-semibold tracking-tight text-slate-50 sm:text-5xl">
            OCR Book Studio
          </h1>
          <p className="mt-3 text-base text-slate-300 sm:text-lg">
            Upload a scanned PDF, let olmOCR-2 reconstruct the layout, and receive
            Markdown or AZW3 ready for your Kindle.
          </p>
        </header>

        <main className="grid gap-6 lg:grid-cols-[1.4fr_1fr]">
          <section className="rounded-3xl border border-white/10 bg-white/10 p-6 backdrop-blur-lg sm:p-8">
            <form className="space-y-6" onSubmit={handleSubmit}>
              <div>
                <label className="block text-sm font-medium text-slate-200">
                  Upload PDF
                </label>
                <label
                  onDragOver={handleDragOver}
                  onDragLeave={handleDragLeave}
                  onDrop={handleDrop}
                  className={`mt-2 flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed border-slate-500/60 bg-slate-900/40 p-6 text-center transition hover:border-indigo-400 hover:bg-slate-900/60 ${
                    isDragging ? "border-indigo-400 bg-slate-900/60" : ""
                  } ${isJobActive || isSubmitting ? "cursor-not-allowed opacity-70" : ""}`}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".pdf"
                    onChange={handleFileInputChange}
                    disabled={isJobActive || isSubmitting}
                    className="hidden"
                  />
                  <div className="flex flex-col items-center gap-3">
                    <span className="rounded-full bg-indigo-500/10 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-indigo-200">
                      Drop PDF
                    </span>
                    <p className="text-sm text-slate-200">
                      Drag & drop your book here or{" "}
                      <span className="underline">browse</span> to select.
                    </p>
                    <p className="text-xs text-slate-400">
                      Limit ~1000 pages - high-resolution scans recommended.
                    </p>
                    {selectedFile && (
                      <p className="mt-2 text-sm text-indigo-200">
                        {selectedFile.name}{" "}
                        <span className="text-slate-400">
                          ({bytesToMegabytes(selectedFile.size)} MB)
                        </span>
                      </p>
                    )}
                  </div>
                </label>
              </div>

              <div>
                <label className="block text-sm font-medium text-slate-200">
                  OCR Model
                </label>
                <div className="mt-2 space-y-2 rounded-xl border border-white/10 bg-slate-900/60 px-4 py-3">
                  <p className="text-sm font-medium text-slate-100">{MODEL_LABEL}</p>
                  <p className="text-xs text-slate-400">{MODEL_HELPER}</p>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-sm font-medium text-slate-200">
                    From page
                  </label>
                  <input
                    type="number"
                    min={1}
                    placeholder="1"
                    value={fromPage}
                    onChange={(event) => setFromPage(event.target.value)}
                    disabled={isJobActive || isSubmitting}
                    className="mt-1 w-full rounded-xl border border-white/10 bg-slate-900/60 px-3 py-2 text-sm text-slate-100 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/40 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-200">
                    To page
                  </label>
                  <input
                    type="number"
                    min={1}
                    placeholder="End"
                    value={toPage}
                    onChange={(event) => setToPage(event.target.value)}
                    disabled={isJobActive || isSubmitting}
                    className="mt-1 w-full rounded-xl border border-white/10 bg-slate-900/60 px-3 py-2 text-sm text-slate-100 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/40 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-200">
                    DPI
                  </label>
                  <input
                    type="number"
                    min={72}
                    max={600}
                    value={dpi}
                    onChange={(event) => {
                      const next = event.target.value;
                      setDpi(
                        next
                          ? Number.parseInt(next, 10)
                          : 300,
                      );
                    }}
                    disabled={isJobActive || isSubmitting}
                    className="mt-1 w-full rounded-xl border border-white/10 bg-slate-900/60 px-3 py-2 text-sm text-slate-100 outline-none focus:border-indigo-400 focus:ring-2 focus:ring-indigo-500/40 disabled:opacity-60"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={addPageBreaks}
                    onChange={(event) => setAddPageBreaks(event.target.checked)}
                    disabled={isJobActive || isSubmitting}
                    className="h-4 w-4 rounded border-white/30 bg-slate-900/60 text-indigo-500 focus:ring-indigo-500/60 disabled:opacity-60"
                  />
                  Insert page break markers
                </label>
                <label className="flex items-center gap-2 text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={generateAzw3}
                    onChange={(event) => setGenerateAzw3(event.target.checked)}
                    disabled={isJobActive || isSubmitting}
                    className="h-4 w-4 rounded border-white/30 bg-slate-900/60 text-indigo-500 focus:ring-indigo-500/60 disabled:opacity-60"
                  />
                  Attempt AZW3 conversion
                </label>
              </div>

              {error && (
                <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
                  {error}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="submit"
                  disabled={!canSubmit}
                  className="inline-flex items-center justify-center rounded-2xl bg-indigo-500 px-6 py-3 text-sm font-semibold text-white shadow-lg shadow-indigo-500/30 transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  {isSubmitting ? "Starting..." : "Start OCR"}
                </button>
                {jobStatus && (
                  <button
                    type="button"
                    onClick={startNewJob}
                    disabled={isJobActive}
                    className="inline-flex items-center justify-center rounded-2xl border border-white/20 px-4 py-2 text-sm text-slate-200 transition hover:border-indigo-400 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    New Job
                  </button>
                )}
              </div>
            </form>
          </section>

          <section className="rounded-3xl border border-white/10 bg-slate-900/60 p-6 backdrop-blur-lg sm:p-8">
            <div className="flex items-center justify-between">
              <h2 className="text-xl font-semibold text-slate-50">Progress</h2>
              <span className="text-xs uppercase tracking-wide text-slate-400">
                {jobStatus?.status ?? "Idle"}
              </span>
            </div>

            <div className="mt-4">
              <div className="h-2 w-full overflow-hidden rounded-full bg-slate-700/60">
                <div
                  className="h-full rounded-full bg-linear-to-r from-indigo-400 via-sky-400 to-cyan-300 transition-all duration-500"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
              <div className="mt-2 flex justify-between text-xs text-slate-400">
                <span>{pageProgressLabel}</span>
                <span>{progressPercent}%</span>
              </div>
            </div>

            {jobStatus && (
              <dl className="mt-6 space-y-3 rounded-2xl bg-slate-950/40 p-4 text-sm text-slate-200">
                <div className="flex justify-between">
                  <dt className="text-slate-400">Model</dt>
                  <dd>{jobStatus.modelLabel ?? MODEL_LABEL}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-400">Page range</dt>
                  <dd>
                    {jobStatus.fromPage ?? 1} →{" "}
                    {jobStatus.toPage ?? (jobStatus.documentTotalPages || "end")}
                  </dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-slate-400">DPI</dt>
                  <dd>{jobStatus.dpi}</dd>
                </div>
                {jobStatus.runtimeMs && (
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Runtime</dt>
                    <dd>{formatRuntime(jobStatus.runtimeMs)}</dd>
                  </div>
                )}
                {jobStatus.errorMessage && (
                  <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm text-red-200">
                    {jobStatus.errorMessage}
                  </div>
                )}
              </dl>
            )}

            <div className="mt-6">
              <h3 className="text-sm font-medium text-slate-300">Activity log</h3>
              <div className="mt-2 h-48 overflow-y-auto rounded-2xl border border-white/5 bg-black/30 p-3 text-xs text-slate-200">
                {logs.length === 0 ? (
                  <p className="text-slate-500">Waiting for job updates...</p>
                ) : (
                  <ul className="space-y-1.5">
                    {logs.map((entry) => (
                      <li key={entry.id} className="flex gap-2">
                        <span className="text-indigo-200/70">
                          {formatTimestamp(entry.timestamp)}
                        </span>
                        <span className="text-slate-100">{entry.message}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
        </div>

            {jobStatus?.status === "completed" && (
              <div className="mt-6 space-y-3 rounded-2xl border border-indigo-400/40 bg-indigo-500/10 p-4">
                <p className="text-sm text-indigo-100">
                  Conversion finished. Download your output below.
                </p>
                <div className="flex flex-wrap gap-3">
                  <a
                    href={`/api/job/${jobStatus.id}/markdown`}
                    className="inline-flex items-center justify-center rounded-2xl bg-indigo-500 px-4 py-2 text-sm font-semibold text-white shadow hover:bg-indigo-400"
                  >
                    Download Markdown
                  </a>
                  {jobStatus.hasAzw3 && (
                    <a
                      href={`/api/job/${jobStatus.id}/azw3`}
                      className="inline-flex items-center justify-center rounded-2xl border border-indigo-300 px-4 py-2 text-sm font-semibold text-indigo-100 hover:border-indigo-200 hover:text-white"
                    >
                      Download AZW3
                    </a>
                  )}
                </div>
        </div>
            )}
          </section>
      </main>
      </div>
    </div>
  );
}

