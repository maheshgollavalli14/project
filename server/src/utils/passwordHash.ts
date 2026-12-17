import { Worker } from 'worker_threads';
import os from 'os';
import bcrypt from 'bcryptjs';

let bcryptPath: string | null = null;
try {
  bcryptPath = require.resolve('bcryptjs');
} catch {
  bcryptPath = null;
}

const WORKER_SCRIPT = `
const { parentPort, workerData } = require('worker_threads');
const bcrypt = require(workerData.bcryptPath);

parentPort.on('message', async (msg) => {
  try {
    if (msg.type === 'compare') {
      const ok = await bcrypt.compare(msg.password, msg.hash);
      parentPort.postMessage({ id: msg.id, result: ok });
    } else if (msg.type === 'hash') {
      const hashed = await bcrypt.hash(msg.password, msg.rounds);
      parentPort.postMessage({ id: msg.id, result: hashed });
    }
  } catch (err) {
    parentPort.postMessage({ id: msg.id, error: err && err.message ? err.message : String(err) });
  }
});
`;

interface PendingTask {
  worker: Worker;
  resolve: (val: any) => void;
  reject: (err: Error) => void;
}

class BcryptWorkerPool {
  private workers: Worker[] = [];
  private nextWorkerIdx = 0;
  private nextTaskId = 1;
  private pending = new Map<number, PendingTask>();
  private initialized = false;

  private failPendingForWorker(w: Worker, reason: string) {
    this.workers = this.workers.filter((item) => item !== w);
    for (const [id, task] of this.pending.entries()) {
      if (task.worker === w) {
        this.pending.delete(id);
        task.reject(new Error(reason));
      }
    }
  }

  private ensureWorkers() {
    if (this.initialized || !bcryptPath) return;
    this.initialized = true;
    const poolSize = Math.max(2, Math.min(4, os.cpus().length));

    for (let i = 0; i < poolSize; i++) {
      try {
        const w = new Worker(WORKER_SCRIPT, {
          eval: true,
          workerData: { bcryptPath },
        });
        w.unref(); // Never prevent graceful server shutdown
        w.on('message', (msg: { id: number; result?: any; error?: string }) => {
          const task = this.pending.get(msg.id);
          if (!task) return;
          this.pending.delete(msg.id);
          if (msg.error) {
            task.reject(new Error(msg.error));
          } else {
            task.resolve(msg.result);
          }
        });
        w.on('error', (err) => {
          this.failPendingForWorker(w, err.message || 'Worker error');
        });
        w.on('exit', (code) => {
          if (code !== 0) {
            this.failPendingForWorker(w, `Worker exited with code ${code}`);
          }
        });
        this.workers.push(w);
      } catch {
        // Fallback to in-thread bcryptjs if worker_threads unavailable
      }
    }
  }

  runTask<T>(payload: Record<string, any>): Promise<T> | null {
    this.ensureWorkers();
    if (this.workers.length === 0) return null;

    const worker = this.workers[this.nextWorkerIdx % this.workers.length];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % this.workers.length;

    const id = this.nextTaskId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { worker, resolve, reject });
      worker.postMessage({ id, ...payload });
    });
  }
}

const pool = new BcryptWorkerPool();

/**
 * Offloads CPU-intensive bcrypt verification off the main Express/Socket.IO event loop
 * while preserving 100% compatibility with existing bcryptjs hashes.
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (process.env.NODE_ENV !== 'test') {
    const offloaded = pool.runTask<boolean>({ type: 'compare', password, hash });
    if (offloaded) {
      return offloaded.catch(() => bcrypt.compare(password, hash));
    }
  }
  return bcrypt.compare(password, hash);
}

/**
 * Offloads CPU-intensive bcrypt hashing off the main Express/Socket.IO event loop.
 */
export async function hashPassword(password: string, rounds = 10): Promise<string> {
  if (process.env.NODE_ENV !== 'test') {
    const offloaded = pool.runTask<string>({ type: 'hash', password, rounds });
    if (offloaded) {
      return offloaded.catch(() => bcrypt.hash(password, rounds));
    }
  }
  return bcrypt.hash(password, rounds);
}
