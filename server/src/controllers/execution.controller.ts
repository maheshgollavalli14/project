import crypto from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { AuthenticatedRequest } from '../middleware/auth.middleware.js';
import { executionQueueService } from '../services/execution/executionQueue.service.js';

const claimSchema = z.object({
  workerId: z.string().min(1).max(128),
});

const heartbeatSchema = z.object({
  workerId: z.string().min(1).max(128),
  jobId: z.string().min(1).max(128),
  phase: z.enum(['COMPILING', 'EXECUTING']).optional(),
});

const completeSchema = z.object({
  workerId: z.string().min(1).max(128),
  jobId: z.string().min(1).max(128),
  result: z.object({
    overallStatus: z.enum([
      'PENDING',
      'RUNNING',
      'ACCEPTED',
      'WRONG_ANSWER',
      'TIME_LIMIT_EXCEEDED',
      'COMPILATION_ERROR',
      'RUNTIME_ERROR',
    ]),
    score: z.number(),
    totalScore: z.number(),
    runtimeMs: z.number(),
    compilationTimeMs: z.number().optional(),
    memoryKb: z.number(),
    passedTests: z.number(),
    totalTests: z.number(),
    testResults: z.array(z.any()),
    compilerError: z.string().optional(),
  }),
});

const failSchema = z.object({
  workerId: z.string().min(1).max(128),
  jobId: z.string().min(1).max(128),
  error: z.string().max(2000).optional(),
  retryable: z.boolean().optional(),
});

export function verifyWorkerSecret(req: Request, res: Response, next: NextFunction): void {
  const configured = process.env.WORKER_SHARED_SECRET;
  // Disabled completely when WORKER_SHARED_SECRET is not configured
  if (!configured || configured.length < 16) {
    res.status(404).json({ success: false, message: 'Not found', code: 'NOT_FOUND' });
    return;
  }

  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    res.status(401).json({ success: false, message: 'Worker authentication required', code: 'WORKER_AUTH_REQUIRED' });
    return;
  }

  const a = Buffer.from(token);
  const b = Buffer.from(configured);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.status(403).json({ success: false, message: 'Invalid worker credentials', code: 'WORKER_AUTH_INVALID' });
    return;
  }

  next();
}

export class ExecutionController {
  static async getJobStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const jobId = String(req.params.jobId || '');
      const job = executionQueueService.getJobForUser(jobId, req.user!.userId, req.user?.role);
      if (!job) {
        res.status(404).json({ success: false, message: 'Execution job not found or expired', code: 'JOB_NOT_FOUND' });
        return;
      }
      res.status(200).json({ success: true, data: { job } });
    } catch (err) {
      next(err);
    }
  }

  static async cancelJob(req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const jobId = String(req.params.jobId || '');
      const result = executionQueueService.cancelJobForUser(jobId, req.user!.userId, req.user?.role);
      if (!result) {
        res.status(404).json({ success: false, message: 'Execution job not found or expired', code: 'JOB_NOT_FOUND' });
        return;
      }
      res.status(200).json({ success: true, data: result });
    } catch (err) {
      next(err);
    }
  }

  static async getMetrics(_req: AuthenticatedRequest, res: Response, next: NextFunction) {
    try {
      const metrics = executionQueueService.getMetrics();
      res.status(200).json({ success: true, data: { metrics } });
    } catch (err) {
      next(err);
    }
  }

  // --- Internal Remote Worker Protocol ---

  static async workerClaim(req: Request, res: Response, next: NextFunction) {
    try {
      const { workerId } = claimSchema.parse(req.body);
      const claimed = executionQueueService.claimNextJob(workerId);
      if (!claimed) {
        res.status(204).end();
        return;
      }
      res.status(200).json({ success: true, data: claimed });
    } catch (err) {
      next(err);
    }
  }

  static async workerHeartbeat(req: Request, res: Response, next: NextFunction) {
    try {
      const { workerId, jobId, phase } = heartbeatSchema.parse(req.body);
      const ok = executionQueueService.heartbeatJob(workerId, jobId, phase);
      res.status(ok ? 200 : 409).json({ success: ok, data: { active: ok } });
    } catch (err) {
      next(err);
    }
  }

  static async workerComplete(req: Request, res: Response, next: NextFunction) {
    try {
      const { workerId, jobId, result } = completeSchema.parse(req.body);
      await executionQueueService.completeClaimedJob(workerId, jobId, result as any);
      res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }

  static async workerFail(req: Request, res: Response, next: NextFunction) {
    try {
      const { workerId, jobId, error, retryable } = failSchema.parse(req.body);
      executionQueueService.failClaimedJob(workerId, jobId, error || 'Worker failure', retryable ?? true);
      res.status(200).json({ success: true });
    } catch (err) {
      next(err);
    }
  }
}
