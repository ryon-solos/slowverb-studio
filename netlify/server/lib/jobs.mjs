/* Job state machine, durable persistence, and background runners. */
import { randomBytes } from "node:crypto";

import { ensureBinaries } from "./config.mjs";
import {
  appendLog,
  composeVideo,
  downloadAudio,
  ensureWorkDir,
  fetchMetadata,
  fetchThumbnail,
  flushLog,
  processAudio,
  removeWorkDir,
  workPath,
} from "./pipeline.mjs";
import {
  deleteKey,
  deletePrefix,
  getJSON,
  listKeys,
  setJSON,
} from "./storage.mjs";
import { PipelineError } from "./pipeline.mjs";
import { tail } from "./process.mjs";

const jobs = new Map();
const running = new Map();
let activeJobId = null;
let cleanupAt = 0;
let stateConfig = null;

export function initJobs(config) {
  stateConfig = config;
}

const TERMINAL = new Set(["ready", "failed"]);

export class StateError extends Error {
  constructor(code, message, status = 409, nextAction = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.nextAction = nextAction;
  }
}

export function newJobId() {
  return randomBytes(6).toString("hex");
}

export function nowISO() {
  return new Date().toISOString();
}

export function isBusy() {
  return Boolean(activeJobId);
}

export function activeJob() {
  return activeJobId;
}

/** Atomically claim the single heavy-work slot before an async setup step. */
export function reserveSlot() {
  if (activeJobId) return false;
  activeJobId = "pending";
  return true;
}

export function releaseSlot() {
  if (activeJobId === "pending") activeJobId = null;
}

export function isRunning(jobId) {
  return running.has(jobId);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalize(job) {
  job.files = job.files || {};
  job.overlays = Array.isArray(job.overlays) ? job.overlays : [];
  job.reverb = job.reverb || {};
  job.stage = job.stage || "idle";
  job.ready_for_upload = Boolean(job.ready_for_upload);
  return job;
}

export async function persist(job) {
  job.updated_at = nowISO();
  normalize(job);
  jobs.set(job.id, job);
  if (stateConfig) await flushLog(stateConfig, job).catch(() => {});
  await setJSON(`jobs/${job.id}.json`, job);
}

export async function loadJob(jobId) {
  if (jobs.has(jobId)) return jobs.get(jobId);
  const job = await getJSON(`jobs/${jobId}.json`);
  if (!job) return null;
  normalize(job);
  jobs.set(jobId, job);
  return job;
}

function publicPayload(job) {
  return {
    url: job.url,
    title: job.title || null,
    duration: job.duration ?? null,
    created_at: job.created_at,
    updated_at: job.updated_at,
    approved_at: job.approved_at || null,
    composed_at: job.composed_at || null,
    processed_duration: job.processed_duration ?? null,
    slow: job.slow ?? null,
    reverb: job.reverb || null,
    overlays: job.overlays || [],
    files: job.files || {},
    stage: job.stage || "idle",
    approved: Boolean(job.approved_at),
    ready_for_upload: Boolean(job.ready_for_upload),
  };
}

export function jobData(job) {
  return publicPayload(job);
}

export function nextAction(job) {
  const id = job.id;
  if (job.status === "created") return `GET /jobs/${id} until status is fetched or awaiting_review.`;
  if (job.status === "fetched") {
    return job.stage === "processing_audio"
      ? `GET /jobs/${id} until status is awaiting_review.`
      : `POST /jobs/${id}/process-audio`;
  }
  if (job.status === "awaiting_review") {
    return `POST /jobs/${id}/approve-audio (or POST /jobs/${id}/process-audio to change slow/reverb first)`;
  }
  if (job.status === "approved") return `POST /jobs/${id}/compose with optional overlays`;
  if (job.status === "composing") return `GET /jobs/${id} until status is ready`;
  if (job.status === "ready") return `GET /jobs/${id}/download`;
  if (job.status === "failed") {
    if (job.approved_at) return `POST /jobs/${id}/compose to retry, or DELETE /jobs/${id}`;
    if (job.files?.audio) return `POST /jobs/${id}/process-audio to retry, or DELETE /jobs/${id}`;
    return `DELETE /jobs/${id}, then POST /jobs with a YouTube URL.`;
  }
  return `GET /jobs/${id}`;
}

export function envelope(job) {
  const failed = job.status === "failed";
  return {
    ok: !failed,
    job_id: job.id,
    status: job.status,
    data: publicPayload(job),
    error: failed && job.error_code
      ? { code: job.error_code, message: job.error_message || "The job failed." }
      : null,
    next_action: nextAction(job),
  };
}

export async function createJob(config, url) {
  const id = newJobId();
  const job = {
    id,
    url,
    status: "created",
    stage: "fetching",
    title: null,
    duration: null,
    created_at: nowISO(),
    updated_at: nowISO(),
    approved_at: null,
    composed_at: null,
    processed_duration: null,
    slow: config.defaultSlow,
    reverb: clone(config.defaultReverb),
    overlays: [],
    files: { log: `media/${id}/log.txt` },
    error_code: null,
    error_message: null,
    ready_for_upload: false,
  };
  await ensureWorkDir(config, id);
  await appendLog(config, job, "job created");
  await persist(job);
  return job;
}

async function markFailed(config, job, error, fallbackCode) {
  job.status = "failed";
  job.stage = "idle";
  job.ready_for_upload = false;
  job.error_code = error.code || fallbackCode || "FAILED";
  job.error_message = String(error.message || "The job failed.").slice(0, 2000);
  await appendLog(config, job, `failed: ${job.error_code}: ${job.error_message}`);
  await persist(job);
}

function begin(config, job, kind, context, task) {
  activeJobId = job.id;
  running.set(job.id, kind);
  const promise = Promise.resolve()
    .then(task)
    .catch(async (error) => {
      const stderr = error.stderr ? `\nstderr:\n${tail(error.stderr, 4000)}` : "";
      const detail = error.detail ? `\ndetail:\n${error.detail}` : "";
      await appendLog(config, job, `${kind} error: ${error.stack || error.message || error}${stderr}${detail}`).catch(() => {});
      const fallback = kind === "compose" ? "COMPOSE_FAILED" : kind === "process" ? "AUDIO_PROCESS_FAILED" : "DOWNLOAD_FAILED";
      await markFailed(config, job, error, fallback).catch(() => {});
    })
    .finally(() => {
      running.delete(job.id);
      if (activeJobId === job.id) activeJobId = null;
    });
  context.waitUntil(promise);
  return promise;
}

async function runInitial(config, job) {
  await appendLog(config, job, `fetch: start url=${job.url}`);
  const meta = await fetchMetadata(config, job.url);
  job.title = meta.title;
  job.duration = meta.duration;
  await appendLog(config, job, `fetch: ok title='${meta.title}' duration=${meta.duration.toFixed(3)}s`);
  await persist(job);

  await fetchThumbnail(config, job, meta);
  await appendLog(config, job, "thumbnail: ok");
  await persist(job);

  await downloadAudio(config, job);
  await appendLog(config, job, "audio: downloaded");
  job.status = "fetched";
  job.stage = "processing_audio";
  await persist(job);

  job.processed_duration = await processAudio(config, job, {
    slow: job.slow,
    reverb: job.reverb,
  });
  job.status = "awaiting_review";
  job.stage = "idle";
  job.error_code = null;
  job.error_message = null;
  await appendLog(
    config,
    job,
    `process-audio: ok duration=${job.processed_duration.toFixed(3)}s slow=${job.slow} in=${job.reverb.in_gain} out=${job.reverb.out_gain} delays=[${job.reverb.delays}] decays=[${job.reverb.decays}]`,
  );
  await persist(job);
}

export function startInitial(config, job, context) {
  return begin(config, job, "initial", context, () => runInitial(config, job));
}

async function runProcess(config, job, slow, reverb) {
  await appendLog(
    config,
    job,
    `process-audio: start slow=${slow} in=${reverb.in_gain} out=${reverb.out_gain} delays=[${reverb.delays}] decays=[${reverb.decays}]`,
  );
  const duration = await processAudio(config, job, { slow, reverb });
  job.slow = slow;
  job.reverb = clone(reverb);
  job.processed_duration = duration;
  job.status = "awaiting_review";
  job.stage = "idle";
  job.error_code = null;
  job.error_message = null;
  await appendLog(config, job, `process-audio: ok duration=${duration.toFixed(3)}s`);
  await persist(job);
}

export function startProcess(config, job, { slow, reverb }, context) {
  if (job.approved_at) {
    throw new StateError(
      "INVALID_STATE",
      "Audio is already approved for this job; delete it and create a new job to change the sound.",
      409,
      nextAction(job),
    );
  }
  if (!["awaiting_review", "fetched", "failed"].includes(job.status)) {
    throw new StateError("INVALID_STATE", "Audio can only be re-rendered before approval.", 409, nextAction(job));
  }
  if (!job.files?.audio) {
    throw new StateError("AUDIO_MISSING", "This job has no source audio to process.", 409, nextAction(job));
  }
  job.slow = slow;
  job.reverb = clone(reverb);
  job.status = "fetched";
  job.stage = "processing_audio";
  job.error_code = null;
  job.error_message = null;
  return begin(config, job, "process", context, async () => {
    await persist(job);
    await runProcess(config, job, slow, reverb);
  });
}

export async function approveAudio(config, job) {
  if (job.status !== "awaiting_review") {
    throw new StateError(
      "INVALID_STATE",
      `Cannot approve while status is ${job.status}.`,
      409,
      nextAction(job),
    );
  }
  job.approved_at = nowISO();
  job.status = "approved";
  job.stage = "idle";
  job.error_code = null;
  job.error_message = null;
  await appendLog(config, job, "approve-audio: approved").catch(() => {});
  await persist(job);
  return job;
}

async function runCompose(config, job, overlays) {
  const duration = Number(job.processed_duration);
  if (!(duration > 0)) throw new PipelineError("COMPOSE_FAILED", "Processed audio duration is missing.", 500);
  await appendLog(config, job, `compose: start overlays=${overlays.length} duration=${duration.toFixed(3)}s`);
  await composeVideo(config, job, { overlays, duration });
  job.status = "ready";
  job.stage = "idle";
  job.ready_for_upload = true;
  job.composed_at = nowISO();
  job.error_code = null;
  job.error_message = null;
  await appendLog(config, job, `compose: ok ready_for_upload=true`);
  await persist(job);
}

export function startCompose(config, job, overlays, context) {
  if (job.status !== "approved" && !(job.status === "failed" && job.approved_at)) {
    throw new StateError(
      "INVALID_STATE",
      "Approve the audio before composing.",
      409,
      job.status === "awaiting_review" ? `POST /jobs/${job.id}/approve-audio` : nextAction(job),
    );
  }
  if (!job.files?.processed_audio) {
    throw new StateError("FILE_MISSING", "Processed audio is missing; re-render the audio first.", 409, nextAction(job));
  }
  job.overlays = clone(overlays);
  job.status = "composing";
  job.stage = "composing";
  job.ready_for_upload = false;
  job.error_code = null;
  job.error_message = null;
  return begin(config, job, "compose", context, async () => {
    await persist(job);
    await runCompose(config, job, overlays);
  });
}

export async function listJobs(config, { limit = 20, status = null } = {}) {
  const keys = (await listKeys("jobs/")).filter((key) => key.endsWith(".json"));
  const records = [];
  for (const key of keys) {
    const job = await getJSON(key);
    if (!job || !job.id) continue;
    if (status && job.status !== status) continue;
    normalize(job);
    jobs.set(job.id, job);
    records.push(job);
  }
  records.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return records.slice(0, Math.max(0, Math.min(100, limit)));
}

export async function deleteJob(config, job) {
  if (running.has(job.id) || activeJobId === job.id || activeJobId === "pending") {
    throw new StateError("BUSY", "The job is still running; wait for it to finish before deleting.", 409, nextAction(job));
  }
  await deletePrefix(`media/${job.id}/`);
  await deleteKey(`jobs/${job.id}.json`);
  jobs.delete(job.id);
  await removeWorkDir(config, job.id);
}

export async function maybeRecover(config, job) {
  if (TERMINAL.has(job.status) || running.has(job.id)) return job;
  // awaiting_review and approved are intentional idle checkpoints, not stale work.
  if (!["created", "fetched", "composing"].includes(job.status)) return job;
  const updated = Date.parse(job.updated_at || job.created_at || 0);
  if (!Number.isFinite(updated)) return job;
  const age = Date.now() - updated;
  if (age > 15 * 60 * 1000) {
    job.status = "failed";
    job.stage = "idle";
    job.ready_for_upload = false;
    job.error_code = job.approved_at ? "COMPOSE_FAILED" : "DOWNLOAD_FAILED";
    job.error_message = "The server restarted before this job finished. Retry the offered step or delete the job.";
    await appendLog(config, job, "recovered: stale non-terminal job marked failed").catch(() => {});
    await persist(job);
  }
  return job;
}

export async function maybeCleanup(config) {
  if (!(config.retentionDays > 0)) return;
  if (Date.now() - cleanupAt < 60 * 60 * 1000) return;
  cleanupAt = Date.now();
  const cutoff = Date.now() - config.retentionDays * 24 * 60 * 60 * 1000;
  const records = await listJobs(config, { limit: 100 });
  for (const job of records) {
    if (running.has(job.id) || activeJobId === job.id || activeJobId === "pending") continue;
    const created = Date.parse(job.created_at || 0);
    if (Number.isFinite(created) && created < cutoff) {
      await deleteJob(config, job).catch(() => {});
    }
  }
}

export async function binaries(config) {
  return ensureBinaries(config);
}

export function mediaWorkPath(config, jobId, name) {
  return workPath(config, jobId, name);
}
