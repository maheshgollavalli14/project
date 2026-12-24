import crypto from 'crypto';
import os from 'os';
import dotenv from 'dotenv';
import { IsolatedRunner } from './services/execution/isolatedRunner.js';
import { logger } from './utils/logger.js';

dotenv.config();

/**
 * Independent CODEBREAK Compiler Worker Process.
 *
 * Security design:
 * - Zero database connection / zero DATABASE_URL required.
 * - Zero JWT_SECRET / SESSION_SECRET / payment keys required.
 * - Runs only with API_SERVER_URL + WORKER_SHARED_SECRET.
 * - Executes untrusted code exclusively through IsolatedRunner with scrubbed env & limits.
 */

const API_SERVER_URL = (process.env.API_SERVER_URL || 'http://localhost:5000').replace(/\/+$/, '');
const WORKER_SHARED_SECRET = process.env.WORKER_SHARED_SECRET || '';
const WORKER_ID_BASE = process.env.WORKER_ID || `worker-${os.hostname()}-${crypto.randomBytes(3).toString('hex')}`;
const WORKER_SLOTS = Math.max(
  1,
  Math.min(16, Math.floor(Number(process.env.WORKER_COUNT || process.env.MAX_CONCURRENT_EXECUTIONS || 2)))
);
const POLL_INTERVAL_MS = Math.max(100, Math.min(5000, Number(process.env.WORKER_POLL_INTERVAL_MS || 250)));
const HEARTBEAT_INTERVAL_MS = Math.max(1000, Math.min(15000, Number(process.env.WORKER_HEARTBEAT_INTERVAL_MS || 5000)));

if (!WORKER_SHARED_SECRET || WORKER_SHARED_SECRET.length < 16) {
  console.error('❌ WORKER_SHARED_SECRET (>= 16 chars) is required to run an independent worker.');
  process.exit(1);
}

let shuttingDown = false;
const activeJobs = new Set<string>();

async function apiPost(pathname: string, body: Record<string, any>) {
  return fetch(`${API_SERVER_URL}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${WORKER_SHARED_SECRET}`,
    },
    body: JSON.stringify(body),
  });
}

async function apiPostWithRetry(
  pathname: string,
  body: Record<string, any>,
  maxAttempts = 3
): Promise<Response | null> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await apiPost(pathname, body);
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) {
        return res;
      }
      logger.warn('Transient worker callback status; retrying', 'CompilerWorker', {
        pathname,
        status: res.status,
        attempt,
      });
    } catch (err: any) {
      logger.warn('Transient worker callback network error; retrying', 'CompilerWorker', {
        pathname,
        attempt,
        error: err?.message || String(err),
      });
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt - 1)));
    }
  }
  return null;
}

function isCompiled(lang: string): boolean {
  const n = (lang || '').toLowerCase().trim();
  return n === 'c' || n === 'cpp' || n === 'c++' || n === 'java';
}

async function runWorkerSlot(slotIndex: number) {
  const workerId = `${WORKER_ID_BASE}-s${slotIndex}`;
  logger.info(`Worker slot started`, 'CompilerWorker', { workerId, apiServerUrl: API_SERVER_URL });

  while (!shuttingDown) {
    try {
      const claimRes = await apiPost('/api/internal/worker/claim', { workerId });
      if (claimRes.status === 204) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        continue;
      }
      if (!claimRes.ok) {
        logger.warn('Failed to claim job from API server', 'CompilerWorker', {
          workerId,
          status: claimRes.status,
        });
        await new Promise((r) => setTimeout(r, Math.max(1000, POLL_INTERVAL_MS * 4)));
        continue;
      }

      const body: any = await claimRes.json();
      const { jobId, payload } = body.data || {};
      if (!jobId || !payload) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        continue;
      }

      activeJobs.add(jobId);
      const currentPhase: 'COMPILING' | 'EXECUTING' = isCompiled(payload.language)
        ? 'COMPILING'
        : 'EXECUTING';

      const hbTimer = setInterval(() => {
        apiPost('/api/internal/worker/heartbeat', {
          workerId,
          jobId,
          phase: currentPhase,
        }).catch(() => {});
      }, HEARTBEAT_INTERVAL_MS);
      if (typeof hbTimer.unref === 'function') hbTimer.unref();

      try {
        const result = await IsolatedRunner.executeCode(
          payload.language,
          payload.code,
          payload.testCases,
          payload.timeLimitMs,
          payload.memoryLimitMb
        );
        const completeRes = await apiPostWithRetry('/api/internal/worker/complete', {
          workerId,
          jobId,
          result,
        });
        if (!completeRes || !completeRes.ok) {
          logger.error('Failed to deliver completed job result after retries', 'CompilerWorker', {
            workerId,
            jobId,
            status: completeRes?.status ?? 'NETWORK_ERROR',
          });
        }
      } catch (execErr: any) {
        logger.error('Worker execution failed', 'CompilerWorker', {
          workerId,
          jobId,
          error: execErr?.message || String(execErr),
        });
        await apiPostWithRetry('/api/internal/worker/fail', {
          workerId,
          jobId,
          error: execErr?.message || 'Execution worker error',
          retryable: true,
        }).catch(() => {});
      } finally {
        clearInterval(hbTimer);
        activeJobs.delete(jobId);
      }
    } catch (loopErr: any) {
      logger.warn('Worker poll loop error', 'CompilerWorker', {
        workerId,
        error: loopErr?.message || String(loopErr),
      });
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  logger.info(`Worker slot exited cleanly`, 'CompilerWorker', { workerId });
}

async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`Received ${signal}; draining ${activeJobs.size} active job(s)...`, 'CompilerWorker');
  const deadline = Date.now() + 10_000;
  while (activeJobs.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
  }
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

Promise.all(Array.from({ length: WORKER_SLOTS }, (_, i) => runWorkerSlot(i + 1))).catch((err) => {
  logger.error('Fatal worker error', 'CompilerWorker', { error: String(err) });
  process.exit(1);
});
