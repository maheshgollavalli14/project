import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { logger } from '../../utils/logger.js';
import { ExecutionResult, IsolatedRunner, TestCaseInput } from './isolatedRunner.js';
import {
  computeScalingRecommendation,
  ExecutionQueueConfig,
  loadExecutionQueueConfig,
  ScalingRecommendation,
} from './executionConfig.js';

export type ExecutionJobState =
  | 'QUEUED'
  | 'COMPILING'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'TIMED_OUT'
  | 'CANCELLED';

export type ExecutionJobMode = 'RUN' | 'SUBMIT';

export interface ExecutionJobPayload {
  userId: string;
  userRole: string;
  questionId: string;
  roundId?: string;
  mode: ExecutionJobMode;
  language: string;
  code: string;
  testCases: TestCaseInput[];
  timeLimitMs: number;
  memoryLimitMb: number;
  metadata?: Record<string, any>;
}

export interface ExecutionJobRecord {
  jobId: string;
  dedupeKey: string;
  userId: string;
  questionId: string;
  roundId?: string;
  mode: ExecutionJobMode;
  language: string;
  status: ExecutionJobState;
  queuePosition: number;
  estimatedWaitMs: number;
  attempts: number;
  maxRetries: number;
  workerId?: string;
  createdAt: number;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
  queueWaitMs?: number;
  compilationTimeMs?: number;
  executionTimeMs?: number;
  error?: string;
  errorCode?: string;
  result?: ExecutionResult;
  /** Optional sanitized payload returned to the owning participant */
  clientPayload?: Record<string, any>;
}

export interface ExecutionJobPublicView {
  jobId: string;
  questionId: string;
  mode: ExecutionJobMode;
  language: string;
  status: ExecutionJobState;
  queuePosition: number;
  estimatedWaitMs: number;
  attempts: number;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  queueWaitMs?: number;
  error?: string;
  errorCode?: string;
  data?: Record<string, any>;
}

export interface ExecutionMetricsSnapshot {
  workerMode: 'embedded' | 'remote';
  queueDepth: number;
  maxQueueSize: number;
  activeJobs: number;
  maxConcurrency: number;
  workerCount: number;
  totalEnqueued: number;
  totalDeduplicated: number;
  totalCompleted: number;
  totalFailed: number;
  totalTimedOut: number;
  totalCancelled: number;
  totalRetried: number;
  totalRejectedFull: number;
  totalWorkerFailures: number;
  avgQueueWaitMs: number;
  avgCompileMs: number;
  avgExecutionMs: number;
  processRssMb: number;
  processHeapMb: number;
  systemFreeRamMb: number;
  systemTotalRamMb: number;
  cpuCount: number;
  activeWorkers: Array<{ workerId: string; jobId: string; status: ExecutionJobState; heartbeatAgoMs: number }>;
  scalingRecommendation: ScalingRecommendation;
}

export type JobStatusListener = (view: ExecutionJobPublicView, ownerUserId: string) => void;
export type JobRunnerFn = (
  payload: ExecutionJobPayload,
  hooks: {
    onPhase: (phase: 'COMPILING' | 'EXECUTING') => void;
    isCancelled: () => boolean;
  }
) => Promise<ExecutionResult>;

export type PostCompletionHook = (
  job: ExecutionJobRecord,
  payload: ExecutionJobPayload,
  result: ExecutionResult
) => Promise<Record<string, any> | undefined>;

interface InternalJobEntry {
  record: ExecutionJobRecord;
  payload: ExecutionJobPayload;
  cancelled: boolean;
  completionPromise: Promise<ExecutionJobRecord>;
  resolveCompletion: (rec: ExecutionJobRecord) => void;
  rejectCompletion: (err: Error) => void;
  onComplete?: PostCompletionHook;
}

function isCompiledLanguage(lang: string): boolean {
  const n = (lang || '').toLowerCase().trim();
  return n === 'c' || n === 'cpp' || n === 'c++' || n === 'java';
}

export function buildDedupeKey(payload: Pick<ExecutionJobPayload, 'userId' | 'questionId' | 'mode' | 'language' | 'code'>): string {
  const hash = crypto
    .createHash('sha256')
    .update(`${payload.language.toLowerCase().trim()}\0${payload.code}`)
    .digest('hex')
    .slice(0, 24);
  return `${payload.userId}:${payload.questionId}:${payload.mode}:${hash}`;
}

export class ExecutionQueueService {
  private readonly config: ExecutionQueueConfig;
  private readonly jobs = new Map<string, InternalJobEntry>();
  private readonly activeDedupeMap = new Map<string, string>(); // dedupeKey -> jobId
  private readonly pendingQueue: string[] = []; // FIFO list of jobIds
  private readonly activeWorkerJobs = new Map<string, string>(); // workerId -> jobId
  private readonly listeners = new Set<JobStatusListener>();
  private readonly runner: JobRunnerFn;

  private embeddedActiveCount = 0;
  private shuttingDown = false;
  private reaperTimer: NodeJS.Timeout | null = null;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private readonly persistPath?: string;

  // Rolling metrics
  private totalEnqueued = 0;
  private totalDeduplicated = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalTimedOut = 0;
  private totalCancelled = 0;
  private totalRetried = 0;
  private totalRejectedFull = 0;
  private totalWorkerFailures = 0;

  private readonly waitSamplesMs: number[] = [];
  private readonly compileSamplesMs: number[] = [];
  private readonly execSamplesMs: number[] = [];
  private readonly maxSamples = 200;

  constructor(options?: {
    config?: Partial<ExecutionQueueConfig>;
    runner?: JobRunnerFn;
    enableMaintenanceTimers?: boolean;
    persistPath?: string;
  }) {
    const base = loadExecutionQueueConfig();
    this.config = { ...base, ...(options?.config || {}) };
    this.persistPath = options?.persistPath ?? this.config.persistPath;
    this.runner =
      options?.runner ||
      (async (payload, hooks) => {
        if (hooks.isCancelled()) {
          const err: any = new Error('Job cancelled before execution');
          err.code = 'JOB_CANCELLED';
          throw err;
        }
        hooks.onPhase(isCompiledLanguage(payload.language) ? 'COMPILING' : 'EXECUTING');
        return IsolatedRunner.executeCode(
          payload.language,
          payload.code,
          payload.testCases,
          payload.timeLimitMs,
          payload.memoryLimitMb
        );
      });

    if (this.persistPath) {
      this.restoreFromDisk();
    }

    if (options?.enableMaintenanceTimers !== false) {
      this.reaperTimer = setInterval(() => this.reapStaleJobs(), Math.min(5000, this.config.staleJobLeaseMs));
      if (typeof this.reaperTimer.unref === 'function') this.reaperTimer.unref();

      this.cleanupTimer = setInterval(() => this.pruneExpiredJobs(), 30000);
      if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
    }
  }

  /**
   * Atomically persists non-terminal jobs (`QUEUED`, `COMPILING`, `EXECUTING`) to disk
   * so single-node API restarts do not silently lose pending execution jobs.
   */
  private persistToDisk(): void {
    if (!this.persistPath) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const activeEntries = [...this.jobs.values()]
        .filter((e) => !e.cancelled && ['QUEUED', 'COMPILING', 'EXECUTING'].includes(e.record.status))
        .map((e) => ({
          record: e.record,
          payload: e.payload,
        }));

      const snapshot = {
        version: 1,
        savedAt: Date.now(),
        pendingQueue: [...this.pendingQueue],
        jobs: activeEntries,
      };
      const tmpPath = `${this.persistPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, JSON.stringify(snapshot), 'utf8');
      fs.renameSync(tmpPath, this.persistPath);
    } catch (err) {
      logger.warn('Failed to persist execution queue snapshot', 'ExecutionQueue', {
        persistPath: this.persistPath,
        error: String(err),
      });
    }
  }

  /**
   * Restores pending and interrupted in-flight jobs after an API restart.
   * Interrupted jobs are safely re-queued up to `maxRetries` rather than silently dropped.
   */
  private restoreFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw);
      const savedJobs: Array<{ record: ExecutionJobRecord; payload: ExecutionJobPayload }> =
        Array.isArray(parsed?.jobs) ? parsed.jobs : [];
      const savedOrder: string[] = Array.isArray(parsed?.pendingQueue) ? parsed.pendingQueue : [];

      const restoredIds = new Set<string>();
      const interruptedIds: string[] = [];

      for (const item of savedJobs) {
        const rec = item?.record;
        const payload = item?.payload;
        if (!rec?.jobId || !payload?.userId || !payload?.questionId) continue;

        let resolveCompletion!: (r: ExecutionJobRecord) => void;
        let rejectCompletion!: (e: Error) => void;
        const completionPromise = new Promise<ExecutionJobRecord>((resolve, reject) => {
          resolveCompletion = resolve;
          rejectCompletion = reject;
        });
        completionPromise.catch(() => {});

        const entry: InternalJobEntry = {
          record: { ...rec },
          payload,
          cancelled: false,
          completionPromise,
          resolveCompletion,
          rejectCompletion,
        };

        if (rec.status === 'COMPILING' || rec.status === 'EXECUTING') {
          if (rec.attempts <= rec.maxRetries) {
            entry.record.status = 'QUEUED';
            entry.record.workerId = undefined;
            entry.record.heartbeatAt = undefined;
            entry.record.error = 'Recovered after API restart; re-queued.';
            this.totalRetried++;
            interruptedIds.push(rec.jobId);
          } else {
            entry.record.status = 'FAILED';
            entry.record.finishedAt = Date.now();
            entry.record.error = 'API restarted after maximum execution attempts.';
            entry.record.errorCode = 'API_RESTART_EXHAUSTED';
            this.totalFailed++;
            entry.resolveCompletion(entry.record);
            this.jobs.set(rec.jobId, entry);
            continue;
          }
        }

        this.jobs.set(rec.jobId, entry);
        this.activeDedupeMap.set(entry.record.dedupeKey, rec.jobId);
        restoredIds.add(rec.jobId);
      }

      // Restore interrupted jobs first (priority) followed by original FIFO pendingQueue
      for (const id of interruptedIds) {
        if (restoredIds.has(id) && !this.pendingQueue.includes(id)) {
          this.pendingQueue.push(id);
        }
      }
      for (const id of savedOrder) {
        if (restoredIds.has(id) && !this.pendingQueue.includes(id)) {
          this.pendingQueue.push(id);
        }
      }
      for (const id of restoredIds) {
        if (!this.pendingQueue.includes(id)) {
          this.pendingQueue.push(id);
        }
      }

      this.refreshQueuePositions();
      if (restoredIds.size > 0) {
        logger.info('Restored execution queue jobs from disk snapshot', 'ExecutionQueue', {
          restoredCount: restoredIds.size,
          requeuedInterrupted: interruptedIds.length,
          persistPath: this.persistPath,
        });
        this.persistToDisk();
        if (this.config.workerMode === 'embedded') {
          setImmediate(() => this.drainEmbedded());
        }
      }
    } catch (err) {
      logger.warn('Failed to restore execution queue snapshot from disk', 'ExecutionQueue', {
        persistPath: this.persistPath,
        error: String(err),
      });
    }
  }

  getConfig(): Readonly<ExecutionQueueConfig> {
    return this.config;
  }

  onStatusChange(listener: JobStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private pushSample(arr: number[], value: number) {
    if (!Number.isFinite(value) || value < 0) return;
    arr.push(value);
    if (arr.length > this.maxSamples) arr.shift();
  }

  private average(arr: number[]): number {
    if (arr.length === 0) return 0;
    return Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
  }

  private estimateWaitMsForPosition(position: number): number {
    const avgJobMs = Math.max(500, this.average(this.compileSamplesMs) + this.average(this.execSamplesMs) || 1500);
    const effectiveSlots = Math.max(1, this.config.maxConcurrentExecutions);
    return Math.round((Math.max(1, position) * avgJobMs) / effectiveSlots);
  }

  private toPublicView(record: ExecutionJobRecord): ExecutionJobPublicView {
    return {
      jobId: record.jobId,
      questionId: record.questionId,
      mode: record.mode,
      language: record.language,
      status: record.status,
      queuePosition: record.queuePosition,
      estimatedWaitMs: record.estimatedWaitMs,
      attempts: record.attempts,
      createdAt: new Date(record.createdAt).toISOString(),
      ...(record.startedAt ? { startedAt: new Date(record.startedAt).toISOString() } : {}),
      ...(record.finishedAt ? { finishedAt: new Date(record.finishedAt).toISOString() } : {}),
      ...(record.queueWaitMs !== undefined ? { queueWaitMs: record.queueWaitMs } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(record.errorCode ? { errorCode: record.errorCode } : {}),
      ...(record.clientPayload ? { data: record.clientPayload } : {}),
    };
  }

  private emitStatus(entry: InternalJobEntry) {
    const view = this.toPublicView(entry.record);
    for (const listener of this.listeners) {
      try {
        listener(view, entry.record.userId);
      } catch (err) {
        logger.warn('Execution status listener error', 'ExecutionQueue', { error: String(err) });
      }
    }
  }

  private refreshQueuePositions() {
    for (let i = 0; i < this.pendingQueue.length; i++) {
      const id = this.pendingQueue[i];
      const entry = this.jobs.get(id);
      if (entry && entry.record.status === 'QUEUED') {
        const nextPos = i + 1;
        const nextWait = this.estimateWaitMsForPosition(nextPos);
        if (entry.record.queuePosition !== nextPos) {
          entry.record.queuePosition = nextPos;
          entry.record.estimatedWaitMs = nextWait;
          this.emitStatus(entry);
        }
      }
    }
  }

  /**
   * Enqueues a new code execution job with FIFO ordering, queue-depth cap,
   * and duplicate-job deduplication.
   */
  enqueue(
    payload: ExecutionJobPayload,
    onComplete?: PostCompletionHook
  ): { job: ExecutionJobPublicView; deduplicated: boolean; completion: Promise<ExecutionJobRecord> } {
    if (this.shuttingDown) {
      const err: any = new Error('Execution service is shutting down. Please retry shortly.');
      err.statusCode = 503;
      err.code = 'EXECUTION_SERVICE_SHUTTING_DOWN';
      throw err;
    }

    const dedupeKey = buildDedupeKey(payload);
    const existingJobId = this.activeDedupeMap.get(dedupeKey);
    if (existingJobId) {
      const existing = this.jobs.get(existingJobId);
      if (
        existing &&
        !existing.cancelled &&
        ['QUEUED', 'COMPILING', 'EXECUTING'].includes(existing.record.status)
      ) {
        this.totalDeduplicated++;
        return {
          job: this.toPublicView(existing.record),
          deduplicated: true,
          completion: existing.completionPromise,
        };
      }
      this.activeDedupeMap.delete(dedupeKey);
    }

    if (this.pendingQueue.length >= this.config.maxQueueSize) {
      this.totalRejectedFull++;
      const err: any = new Error(
        `Execution queue is full (${this.pendingQueue.length}/${this.config.maxQueueSize}). Please retry in a few seconds.`
      );
      err.statusCode = 503;
      err.code = 'EXECUTION_QUEUE_BUSY';
      throw err;
    }

    const jobId = crypto.randomUUID();
    const now = Date.now();
    const queuePosition = this.pendingQueue.length + 1;

    let resolveCompletion!: (rec: ExecutionJobRecord) => void;
    let rejectCompletion!: (err: Error) => void;
    const completionPromise = new Promise<ExecutionJobRecord>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });
    // Prevent unhandled rejection when caller is async-fire-and-forget
    completionPromise.catch(() => {});

    const record: ExecutionJobRecord = {
      jobId,
      dedupeKey,
      userId: payload.userId,
      questionId: payload.questionId,
      roundId: payload.roundId,
      mode: payload.mode,
      language: payload.language.toLowerCase().trim(),
      status: 'QUEUED',
      queuePosition,
      estimatedWaitMs: this.estimateWaitMsForPosition(queuePosition),
      attempts: 0,
      maxRetries: this.config.maxRetries,
      createdAt: now,
    };

    const entry: InternalJobEntry = {
      record,
      payload,
      cancelled: false,
      completionPromise,
      resolveCompletion,
      rejectCompletion,
      onComplete,
    };

    this.jobs.set(jobId, entry);
    this.activeDedupeMap.set(dedupeKey, jobId);
    this.pendingQueue.push(jobId);
    this.totalEnqueued++;
    this.persistToDisk();

    this.emitStatus(entry);

    if (this.config.workerMode === 'embedded') {
      setImmediate(() => this.drainEmbedded());
    }

    return {
      job: this.toPublicView(record),
      deduplicated: false,
      completion: completionPromise,
    };
  }

  /**
   * Runs one job through the queue and waits for the verdict. This is the ONLY way the API server
   * executes participant code outside the async endpoints, so WORKER_MODE=remote always keeps
   * participant code off the API server.
   *
   * A busy queue is never reported as a wrong answer: we wait and retry until maxWaitMs, then throw.
   */
  async runAndWait(payload: ExecutionJobPayload, maxWaitMs = 40_000): Promise<ExecutionResult> {
    const deadline = Date.now() + maxWaitMs;
    let lastError: any = null;

    while (Date.now() < deadline) {
      try {
        const { completion } = this.enqueue({
          ...payload,
          metadata: { ...payload.metadata, noQueueTimeout: true },
        });
        let timer: NodeJS.Timeout | undefined;
        const record = await Promise.race([
          completion,
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
          }),
        ]);
        clearTimeout(timer);
        if (record?.result) return record.result;
        if (record?.errorCode === 'EXECUTION_WALL_TIMEOUT') {
          return {
            overallStatus: 'TIME_LIMIT_EXCEEDED',
            score: 0,
            totalScore: payload.testCases.reduce((acc, t) => acc + t.weight, 0),
            runtimeMs: payload.timeLimitMs,
            memoryKb: 0,
            passedTests: 0,
            totalTests: payload.testCases.length,
            testResults: [],
          };
        }
        lastError = Object.assign(new Error(record?.error || 'The judge is busy. Please try again in a moment.'), {
          code: record?.errorCode || 'EXECUTION_QUEUE_TIMEOUT',
        });
      } catch (err: any) {
        lastError = err;
        if (err?.code === 'EXECUTION_SERVICE_SHUTTING_DOWN') break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    lastError.statusCode = 503;
    throw lastError;
  }

  /** Number of official submissions still waiting for a verdict in the given rounds */
  countPendingSubmissions(roundIds: string[]): number {
    let count = 0;
    for (const { record } of this.jobs.values()) {
      if (
        record.mode === 'SUBMIT' &&
        record.roundId &&
        roundIds.includes(record.roundId) &&
        ['QUEUED', 'COMPILING', 'EXECUTING'].includes(record.status)
      ) {
        count++;
      }
    }
    return count;
  }

  /**
   * Owner-scoped job status lookup. Throws 403 if a different non-admin participant queries the job.
   */
  getJobForUser(jobId: string, requesterId: string, requesterRole?: string): ExecutionJobPublicView | null {
    const entry = this.jobs.get(jobId);
    if (!entry) return null;
    if (requesterRole !== 'ADMIN' && entry.record.userId !== requesterId) {
      const err: any = new Error('Access denied: you cannot view another participant’s execution job.');
      err.statusCode = 403;
      err.code = 'JOB_ACCESS_DENIED';
      throw err;
    }
    return this.toPublicView(entry.record);
  }

  /**
   * Internal record lookup for backend/tests.
   */
  getJobRecord(jobId: string): ExecutionJobRecord | null {
    return this.jobs.get(jobId)?.record || null;
  }

  /**
   * Owner-scoped job cancellation. Safely removes queued jobs immediately or marks active jobs cancelled.
   */
  cancelJobForUser(
    jobId: string,
    requesterId: string,
    requesterRole?: string
  ): { cancelled: boolean; status: ExecutionJobState } | null {
    const entry = this.jobs.get(jobId);
    if (!entry) return null;
    if (requesterRole !== 'ADMIN' && entry.record.userId !== requesterId) {
      const err: any = new Error('Access denied: you cannot cancel another participant’s execution job.');
      err.statusCode = 403;
      err.code = 'JOB_ACCESS_DENIED';
      throw err;
    }

    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(entry.record.status)) {
      return { cancelled: false, status: entry.record.status };
    }

    entry.cancelled = true;
    const qIdx = this.pendingQueue.indexOf(jobId);
    if (qIdx !== -1) {
      this.pendingQueue.splice(qIdx, 1);
      this.refreshQueuePositions();
    }

    this.finalizeEntry(entry, 'CANCELLED', {
      error: 'Execution cancelled by user.',
      errorCode: 'JOB_CANCELLED',
    });

    return { cancelled: true, status: 'CANCELLED' };
  }

  /**
   * Internal worker protocol: claim the next FIFO job (used by independent worker containers).
   */
  claimNextJob(workerId: string): { jobId: string; payload: ExecutionJobPayload; attempt: number } | null {
    if (this.shuttingDown) return null;

    while (this.pendingQueue.length > 0) {
      const nextId = this.pendingQueue.shift()!;
      const entry = this.jobs.get(nextId);
      if (!entry || entry.cancelled || entry.record.status !== 'QUEUED') {
        continue;
      }

      const now = Date.now();
      // Check queue wait timeout before assigning to worker
      if (!entry.payload.metadata?.noQueueTimeout && now - entry.record.createdAt > this.config.queueTimeoutMs) {
        this.finalizeEntry(entry, 'TIMED_OUT', {
          error: 'Timed out waiting for an available execution worker. Please retry.',
          errorCode: 'EXECUTION_QUEUE_TIMEOUT',
        });
        continue;
      }

      entry.record.attempts += 1;
      entry.record.workerId = workerId;
      entry.record.startedAt = now;
      entry.record.heartbeatAt = now;
      entry.record.queueWaitMs = now - entry.record.createdAt;
      entry.record.queuePosition = 0;
      entry.record.estimatedWaitMs = 0;
      entry.record.status = isCompiledLanguage(entry.payload.language) ? 'COMPILING' : 'EXECUTING';

      this.pushSample(this.waitSamplesMs, entry.record.queueWaitMs);
      this.activeWorkerJobs.set(workerId, nextId);
      this.refreshQueuePositions();
      this.persistToDisk();
      this.emitStatus(entry);

      return {
        jobId: nextId,
        payload: entry.payload,
        attempt: entry.record.attempts,
      };
    }

    this.refreshQueuePositions();
    return null;
  }

  /**
   * Internal worker protocol: refresh worker lease heartbeat and optional phase (`COMPILING` -> `EXECUTING`).
   */
  heartbeatJob(workerId: string, jobId: string, phase?: 'COMPILING' | 'EXECUTING'): boolean {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.cancelled || entry.record.workerId !== workerId) {
      return false;
    }
    entry.record.heartbeatAt = Date.now();
    if (phase && entry.record.status !== phase && ['COMPILING', 'EXECUTING'].includes(entry.record.status)) {
      entry.record.status = phase;
      this.emitStatus(entry);
    }
    return true;
  }

  /**
   * Internal worker protocol: submit structured execution result for a claimed job.
   */
  async completeClaimedJob(workerId: string, jobId: string, result: ExecutionResult): Promise<void> {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.record.workerId !== workerId) return;
    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(entry.record.status)) return;
    this.activeWorkerJobs.delete(workerId);

    if (entry.cancelled) return;

    entry.record.result = result;
    entry.record.compilationTimeMs = result.compilationTimeMs ?? 0;
    entry.record.executionTimeMs = result.runtimeMs ?? 0;
    this.pushSample(this.compileSamplesMs, entry.record.compilationTimeMs);
    this.pushSample(this.execSamplesMs, entry.record.executionTimeMs);

    if (entry.onComplete) {
      try {
        const clientPayload = await entry.onComplete(entry.record, entry.payload, result);
        if (clientPayload) {
          entry.record.clientPayload = clientPayload;
        }
      } catch (err: any) {
        logger.error('Post-execution hook failed', 'ExecutionQueue', { jobId, error: String(err) });
        this.finalizeEntry(entry, 'FAILED', {
          error: err?.message || 'Failed to persist execution result',
          errorCode: err?.code || 'POST_EXECUTION_ERROR',
        });
        return;
      }
    }

    const finalState: ExecutionJobState =
      result.overallStatus === 'TIME_LIMIT_EXCEEDED' ? 'TIMED_OUT' : 'COMPLETED';
    this.finalizeEntry(entry, finalState);
  }

  /**
   * Internal worker protocol: report worker failure / crash; safely re-queues up to `maxRetries`.
   */
  failClaimedJob(workerId: string, jobId: string, errorMessage: string, retryable = true): void {
    const entry = this.jobs.get(jobId);
    if (!entry || entry.record.workerId !== workerId) return;
    this.activeWorkerJobs.delete(workerId);
    this.totalWorkerFailures++;

    if (entry.cancelled) return;

    if (retryable && entry.record.attempts <= entry.record.maxRetries && !this.shuttingDown) {
      this.totalRetried++;
      entry.record.status = 'QUEUED';
      entry.record.workerId = undefined;
      entry.record.heartbeatAt = undefined;
      entry.record.error = `Worker interrupted; re-queued (attempt ${entry.record.attempts + 1}).`;
      this.pendingQueue.unshift(jobId);
      this.refreshQueuePositions();
      this.persistToDisk();
      this.emitStatus(entry);
      if (this.config.workerMode === 'embedded') {
        setImmediate(() => this.drainEmbedded());
      }
      return;
    }

    this.finalizeEntry(entry, 'FAILED', {
      error: errorMessage || 'Execution worker failed.',
      errorCode: 'WORKER_FAILURE',
    });
  }

  /**
   * Re-queues jobs whose worker heartbeat expired (worker crash recovery).
   */
  reapStaleJobs(now = Date.now()): number {
    let recovered = 0;
    for (const [workerId, jobId] of [...this.activeWorkerJobs.entries()]) {
      const entry = this.jobs.get(jobId);
      if (!entry || ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(entry.record.status)) {
        this.activeWorkerJobs.delete(workerId);
        continue;
      }
      const lastBeat = entry.record.heartbeatAt || entry.record.startedAt || entry.record.createdAt;
      if (now - lastBeat > this.config.staleJobLeaseMs) {
        logger.warn('Recovering stale job from unresponsive worker', 'ExecutionQueue', {
          workerId,
          jobId,
          staleMs: now - lastBeat,
        });
        this.failClaimedJob(workerId, jobId, 'Execution worker stopped responding.', true);
        recovered++;
      }
    }

    // Also expire queued jobs that exceeded queueTimeoutMs
    for (let i = this.pendingQueue.length - 1; i >= 0; i--) {
      const id = this.pendingQueue[i];
      const entry = this.jobs.get(id);
      if (!entry) {
        this.pendingQueue.splice(i, 1);
        continue;
      }
      if (!entry.payload.metadata?.noQueueTimeout && now - entry.record.createdAt > this.config.queueTimeoutMs) {
        this.pendingQueue.splice(i, 1);
        this.finalizeEntry(entry, 'TIMED_OUT', {
          error: 'Timed out waiting for an available execution worker. Please retry.',
          errorCode: 'EXECUTION_QUEUE_TIMEOUT',
        });
      }
    }
    if (recovered > 0) this.refreshQueuePositions();
    return recovered;
  }

  private pruneExpiredJobs(now = Date.now()) {
    for (const [jobId, entry] of this.jobs.entries()) {
      if (
        entry.record.finishedAt &&
        now - entry.record.finishedAt > this.config.jobRetentionMs
      ) {
        this.jobs.delete(jobId);
      }
    }
  }

  private finalizeEntry(
    entry: InternalJobEntry,
    status: ExecutionJobState,
    errInfo?: { error?: string; errorCode?: string }
  ) {
    if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(entry.record.status)) {
      return;
    }

    entry.record.status = status;
    entry.record.queuePosition = 0;
    entry.record.estimatedWaitMs = 0;
    entry.record.finishedAt = Date.now();
    if (errInfo?.error) entry.record.error = errInfo.error;
    if (errInfo?.errorCode) entry.record.errorCode = errInfo.errorCode;

    if (this.activeDedupeMap.get(entry.record.dedupeKey) === entry.record.jobId) {
      this.activeDedupeMap.delete(entry.record.dedupeKey);
    }

    if (status === 'COMPLETED') this.totalCompleted++;
    else if (status === 'FAILED') this.totalFailed++;
    else if (status === 'TIMED_OUT') this.totalTimedOut++;
    else if (status === 'CANCELLED') this.totalCancelled++;

    this.emitStatus(entry);
    this.persistToDisk();
    entry.resolveCompletion(entry.record);
  }

  private drainEmbedded() {
    while (
      !this.shuttingDown &&
      this.embeddedActiveCount < this.config.maxConcurrentExecutions &&
      this.pendingQueue.length > 0
    ) {
      const workerId = `embedded-${crypto.randomBytes(4).toString('hex')}`;
      const claimed = this.claimNextJob(workerId);
      if (!claimed) break;

      this.embeddedActiveCount++;
      const entry = this.jobs.get(claimed.jobId);
      if (!entry) {
        this.embeddedActiveCount--;
        continue;
      }

      // Guard against runaway execution exceeding compile + execution + margin
      const hardTimeoutMs =
        (isCompiledLanguage(claimed.payload.language) ? this.config.compileTimeoutMs : 0) +
        Math.max(1000, claimed.payload.timeLimitMs * Math.max(1, claimed.payload.testCases.length)) +
        5000;

      let finished = false;
      const hardTimer = setTimeout(() => {
        if (finished) return;
        finished = true;
        entry.cancelled = true;
        this.activeWorkerJobs.delete(workerId);
        this.finalizeEntry(entry, 'TIMED_OUT', {
          error: 'Execution job exceeded maximum allowed wall time.',
          errorCode: 'EXECUTION_WALL_TIMEOUT',
        });
      }, hardTimeoutMs);
      if (typeof hardTimer.unref === 'function') hardTimer.unref();

      this.runner(claimed.payload, {
        onPhase: (phase) => this.heartbeatJob(workerId, claimed.jobId, phase),
        isCancelled: () => entry.cancelled,
      })
        .then(async (result) => {
          if (finished) return;
          finished = true;
          clearTimeout(hardTimer);
          await this.completeClaimedJob(workerId, claimed.jobId, result);
        })
        .catch((err) => {
          if (finished) return;
          finished = true;
          clearTimeout(hardTimer);
          if (err?.code === 'JOB_CANCELLED' || entry.cancelled) {
            this.activeWorkerJobs.delete(workerId);
            return;
          }
          this.failClaimedJob(workerId, claimed.jobId, err?.message || String(err), true);
        })
        .finally(() => {
          this.embeddedActiveCount = Math.max(0, this.embeddedActiveCount - 1);
          if (!this.shuttingDown) {
            setImmediate(() => this.drainEmbedded());
          }
        });
    }
  }

  getMetrics(): ExecutionMetricsSnapshot {
    const now = Date.now();
    const mem = process.memoryUsage();
    const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
    const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
    const avgCompileMs = this.average(this.compileSamplesMs);
    const avgExecutionMs = this.average(this.execSamplesMs);
    const activeWorkers = [...this.activeWorkerJobs.entries()].map(([workerId, jobId]) => {
      const rec = this.jobs.get(jobId)?.record;
      return {
        workerId,
        jobId,
        status: rec?.status || 'EXECUTING',
        heartbeatAgoMs: rec?.heartbeatAt ? now - rec.heartbeatAt : 0,
      };
    });

    const scalingRecommendation = computeScalingRecommendation({
      availableRamMb: freeRamMb,
      cpuCount: Math.max(1, os.cpus().length),
      queueLength: this.pendingQueue.length,
      avgExecutionMs: Math.max(500, avgCompileMs + avgExecutionMs),
      activeWorkers: activeWorkers.length,
      configuredMaxConcurrency: this.config.maxConcurrentExecutions,
      maxMemoryPerJobMb: this.config.maxMemoryMb,
      maxCpuPerJob: this.config.maxCpuLimit,
    });

    return {
      workerMode: this.config.workerMode,
      queueDepth: this.pendingQueue.length,
      maxQueueSize: this.config.maxQueueSize,
      activeJobs: activeWorkers.length,
      maxConcurrency: this.config.maxConcurrentExecutions,
      workerCount: this.config.workerCount,
      totalEnqueued: this.totalEnqueued,
      totalDeduplicated: this.totalDeduplicated,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalTimedOut: this.totalTimedOut,
      totalCancelled: this.totalCancelled,
      totalRetried: this.totalRetried,
      totalRejectedFull: this.totalRejectedFull,
      totalWorkerFailures: this.totalWorkerFailures,
      avgQueueWaitMs: this.average(this.waitSamplesMs),
      avgCompileMs,
      avgExecutionMs,
      processRssMb: Math.round(mem.rss / (1024 * 1024)),
      processHeapMb: Math.round(mem.heapUsed / (1024 * 1024)),
      systemFreeRamMb: freeRamMb,
      systemTotalRamMb: totalRamMb,
      cpuCount: Math.max(1, os.cpus().length),
      activeWorkers,
      scalingRecommendation,
    };
  }

  /**
   * Graceful shutdown: stops accepting new jobs and clears timers.
   * When disk persistence (`persistPath`) is configured, non-terminal jobs are flushed
   * to disk and preserved across restarts instead of cancelled.
   */
  async shutdown(graceMs = 5000): Promise<void> {
    this.shuttingDown = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    if (this.persistPath) {
      this.persistToDisk();
    } else {
      while (this.pendingQueue.length > 0) {
        const id = this.pendingQueue.shift()!;
        const entry = this.jobs.get(id);
        if (entry) {
          this.finalizeEntry(entry, 'CANCELLED', {
            error: 'Server shutting down before job started.',
            errorCode: 'EXECUTION_SERVICE_SHUTTING_DOWN',
          });
        }
      }
    }

    const deadline = Date.now() + graceMs;
    while (this.embeddedActiveCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

// Singleton shared by the Express API server
export const executionQueueService = new ExecutionQueueService();
