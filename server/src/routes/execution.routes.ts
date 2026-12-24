import { Router } from 'express';
import { Role } from '@prisma/client';
import { ExecutionController, verifyWorkerSecret } from '../controllers/execution.controller.js';
import { authenticate, requireRole } from '../middleware/auth.middleware.js';

const router = Router();

// Participant / Admin job lifecycle endpoints (strictly owner-scoped)
router.get('/execution/jobs/:jobId', authenticate, ExecutionController.getJobStatus);
router.delete('/execution/jobs/:jobId', authenticate, ExecutionController.cancelJob);

// Admin-only queue & worker telemetry
router.get('/execution/metrics', authenticate, requireRole([Role.ADMIN]), ExecutionController.getMetrics);

// Internal independent worker protocol (disabled unless WORKER_SHARED_SECRET >= 16 chars)
router.post('/internal/worker/claim', verifyWorkerSecret, ExecutionController.workerClaim);
router.post('/internal/worker/heartbeat', verifyWorkerSecret, ExecutionController.workerHeartbeat);
router.post('/internal/worker/complete', verifyWorkerSecret, ExecutionController.workerComplete);
router.post('/internal/worker/fail', verifyWorkerSecret, ExecutionController.workerFail);

export default router;
