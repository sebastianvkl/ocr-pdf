import { randomUUID } from "node:crypto";

import { Job, JobLogEntry, JobStatus, ModelChoice } from "./types";

declare global {
  var __ocrJobStore__: Map<string, Job> | undefined;
}

const JOB_LOG_LIMIT = 200;

const resolveStore = (): Map<string, Job> => {
  if (!globalThis.__ocrJobStore__) {
    globalThis.__ocrJobStore__ = new Map();
  }
  return globalThis.__ocrJobStore__;
};

const jobs = resolveStore();

export interface CreateJobOptions {
  id?: string;
  model: ModelChoice;
  originalFilename: string;
  jobDir: string;
  fromPage?: number;
  toPage?: number;
  dpi: number;
  addPageBreaks: boolean;
  generateAzw3: boolean;
}

const now = () => Date.now();

export const createJob = (options: CreateJobOptions): Job => {
  const id = options.id ?? randomUUID();
  const timestamp = now();

  const job: Job = {
    id,
    status: "pending",
    model: options.model,
    originalFilename: options.originalFilename,
    jobDir: options.jobDir,
    totalPages: 0,
    documentTotalPages: 0,
    processedPages: 0,
    fromPage: options.fromPage,
    toPage: options.toPage,
    dpi: options.dpi,
    addPageBreaks: options.addPageBreaks,
    generateAzw3: options.generateAzw3,
    hasAzw3: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    logs: [],
  };

  jobs.set(id, job);
  return job;
};

export const getJob = (id: string): Job | undefined => jobs.get(id);

const getJobOrThrow = (id: string): Job => {
  const job = jobs.get(id);
  if (!job) {
    throw new Error(`Job ${id} not found`);
  }
  return job;
};

type JobUpdate = Partial<
  Omit<Job, "id" | "logs" | "createdAt" | "model" | "jobDir" | "originalFilename">
>;

export const updateJob = (id: string, updates: JobUpdate): Job => {
  const job = getJobOrThrow(id);
  Object.assign(job, updates);
  job.updatedAt = now();
  return job;
};

export const setJobStatus = (id: string, status: JobStatus): Job => {
  return updateJob(id, { status });
};

export const setJobError = (id: string, errorMessage: string): Job => {
  const job = getJobOrThrow(id);
  job.status = "error";
  job.errorMessage = errorMessage;
  job.updatedAt = now();
  job.completedAt = now();
  appendLog(id, `Job failed: ${errorMessage}`);
  return job;
};

export const appendLog = (id: string, message: string): JobLogEntry => {
  const job = getJobOrThrow(id);
  const entry: JobLogEntry = {
    id: randomUUID(),
    timestamp: now(),
    message,
  };
  job.logs.push(entry);
  if (job.logs.length > JOB_LOG_LIMIT) {
    job.logs.splice(0, job.logs.length - JOB_LOG_LIMIT);
  }
  job.updatedAt = entry.timestamp;
  return entry;
};

export const touchJob = (id: string): Job => {
  const job = getJobOrThrow(id);
  job.updatedAt = now();
  return job;
};

export const completeJob = (id: string, updates: JobUpdate = {}): Job => {
  const job = getJobOrThrow(id);
  job.status = "completed";
  job.completedAt = now();
  Object.assign(job, updates);
  job.updatedAt = job.completedAt;
  return job;
};

export const listJobs = (): Job[] => Array.from(jobs.values());

export const getLogTail = (job: Job, tail: number): JobLogEntry[] => {
  if (tail <= 0) return [];
  return job.logs.slice(-tail);
};

// TODO: Persist job metadata to disk for durability if the process restarts.


