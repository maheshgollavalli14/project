import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { io as ioClient, Socket } from 'socket.io-client';
import { app, server } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import {
  ExecutionQueueService,
  ExecutionJobPublicView,
} from '../src/services/execution/executionQueue.service.js';
import { computeScalingRecommendation } from '../src/services/execution/executionConfig.js';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import {
  Role,
  ContestStatus,
  RoundStatus,
  RoundType,
  QuestionType,
  Difficulty,
} from '@prisma/client';

describe('CODEBREAK Scalable Execution Queue, Worker Lifecycle & Async API Suite', () => {
  const emailA = 'queue_arch_a@codebreak.dev';
  const emailB = 'queue_arch_b@codebreak.dev';
  const adminEmail = 'queue_arch_admin@codebreak.dev';
  const contestTitle = 'CODEBREAK QUEUE ARCH TEST CONTEST';

  let tokenA = '';
  let tokenB = '';
  let adminToken = '';
  let userAId = '';
  let userBId = '';
  let contestId = '';
  let round2Id = '';
  let optQId = '';
  let codingQId = '';
  let port = 0;

  beforeAll(async () => {
    const emails = [emailA, emailB, adminEmail];
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.questionLanguageDraft.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.contest.deleteMany({ where: { title: contestTitle } });

    const hash = await bcrypt.hash('Test@1234', 6);
    const [uA, uB] = await Promise.all([
      prisma.user.create({
        data: {
          email: emailA,
          passwordHash: hash,
          role: Role.PARTICIPANT,
          profile: { create: { fullName: 'Queue A', college: 'Lab', phone: '9000001001', participantId: 'CB-QA-1' } },
        },
      }),
      prisma.user.create({
        data: {
          email: emailB,
          passwordHash: hash,
          role: Role.PARTICIPANT,
          profile: { create: { fullName: 'Queue B', college: 'Lab', phone: '9000001002', participantId: 'CB-QA-2' } },
        },
      }),
      prisma.user.create({
        data: {
          email: adminEmail,
          passwordHash: hash,
          role: Role.ADMIN,
          profile: { create: { fullName: 'Queue Admin', college: 'HQ', phone: '9000001000', participantId: 'CB-QA-ADM' } },
        },
      }),
    ]);
    userAId = uA.id;
    userBId = uB.id;

    const now = Date.now();
    const contest = await prisma.contest.create({
      data: {
        title: contestTitle,
        description: 'Isolated queue architecture test contest',
        status: ContestStatus.ACTIVE,
        rounds: {
          create: [
            {
              roundNumber: 1,
              title: 'R1 Jumbled',
              description: 'R1',
              type: RoundType.DEBUGGING_JUMBLED,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now - 60_000),
              endTime: new Date(now + 3600_000),
              durationMinutes: 45,
            },
            {
              roundNumber: 2,
              title: 'R2 Optimization',
              description: 'R2',
              type: RoundType.OPTIMIZATION,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now - 60_000),
              endTime: new Date(now + 3600_000),
              durationMinutes: 45,
            },
          ],
        },
      },
      include: { rounds: true },
    });
    contestId = contest.id;
    round2Id = contest.rounds.find((r) => r.roundNumber === 2)!.id;

    const q = await prisma.question.create({
      data: {
        roundId: round2Id,
        orderNumber: 1,
        title: 'Double Integer',
        description: 'Print x * 2',
        type: QuestionType.OPTIMIZATION,
        difficulty: Difficulty.EASY,
        points: 20,
        timeLimitMs: 2500,
        memoryLimitMb: 128,
        allowedLanguages: 'python,c,cpp,java',
        initialCode: 'print(int(input())*2)',
        testCases: {
          create: [
            { input: '21', expectedOutput: '42', isPublic: true, weight: 1 },
            { input: '50', expectedOutput: '100', isPublic: false, weight: 1 },
          ],
        },
      },
    });
    optQId = q.id;

    const cq = await prisma.question.create({
      data: {
        roundId: contest.rounds.find((r) => r.roundNumber === 1)!.id,
        orderNumber: 1,
        title: 'R1 Add Two',
        description: 'Add two numbers',
        type: QuestionType.DEBUGGING,
        difficulty: Difficulty.EASY,
        points: 10,
        timeLimitMs: 2500,
        memoryLimitMb: 128,
        testCases: {
          create: [
            { input: '2 3', expectedOutput: '5', isPublic: true, weight: 1 },
            { input: '7 8', expectedOutput: '15', isPublic: false, weight: 1 },
          ],
        },
      },
    });
    codingQId = cq.id;

    const login = async (email: string) => {
      const r = await request(app).post('/api/auth/login').send({ email, password: 'Test@1234' });
      expect(r.status).toBe(200);
      return r.body.data.token as string;
    };
    tokenA = await login(emailA);
    tokenB = await login(emailB);
    adminToken = await login(adminEmail);

    await new Promise<void>((resolve) => {
      if (server.listening) {
        port = (server.address() as any).port;
        resolve();
      } else {
        server.listen(0, '127.0.0.1', () => {
          port = (server.address() as any).port;
          resolve();
        });
      }
    });
  });

  afterAll(async () => {
    const emails = [emailA, emailB, adminEmail];
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.questionLanguageDraft.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    if (contestId) await prisma.contest.deleteMany({ where: { id: contestId } });
  });

  describe('A. Queue Mechanics, FIFO, Deduplication, Cancellation & Capacity Caps', () => {
    it('enforces FIFO scheduling, unique job IDs, and MAX_QUEUE_SIZE rejection (503)', async () => {
      const order: string[] = [];
      const queue = new ExecutionQueueService({
        config: { workerMode: 'remote', maxQueueSize: 3, maxConcurrentExecutions: 1 },
        enableMaintenanceTimers: false,
      });

      const basePayload = {
        userId: 'u1',
        userRole: 'PARTICIPANT',
        questionId: 'q1',
        mode: 'RUN' as const,
        language: 'python',
        testCases: [],
        timeLimitMs: 1000,
        memoryLimitMb: 64,
      };

      const j1 = queue.enqueue({ ...basePayload, code: 'print(1)' });
      const j2 = queue.enqueue({ ...basePayload, code: 'print(2)' });
      const j3 = queue.enqueue({ ...basePayload, code: 'print(3)' });
      expect(new Set([j1.job.jobId, j2.job.jobId, j3.job.jobId]).size).toBe(3);
      expect(j1.job.queuePosition).toBe(1);
      expect(j2.job.queuePosition).toBe(2);
      expect(j3.job.queuePosition).toBe(3);

      expect(() => queue.enqueue({ ...basePayload, code: 'print(4)' })).toThrow(/queue is full/i);

      for (const w of ['w1', 'w2', 'w3']) {
        const claimed = queue.claimNextJob(w)!;
        order.push(claimed.payload.code);
        await queue.completeClaimedJob(w, claimed.jobId, {
          overallStatus: 'ACCEPTED',
          score: 1,
          totalScore: 1,
          runtimeMs: 10,
          memoryKb: 1024,
          passedTests: 1,
          totalTests: 1,
          testResults: [],
        });
      }
      expect(order).toEqual(['print(1)', 'print(2)', 'print(3)']);
      await queue.shutdown(100);
    });

    it('deduplicates identical active jobs and cancels queued jobs cleanly', async () => {
      const events: string[] = [];
      const queue = new ExecutionQueueService({
        config: { workerMode: 'remote', maxQueueSize: 10 },
        enableMaintenanceTimers: false,
      });
      queue.onStatusChange((view) => events.push(`${view.jobId.slice(0, 4)}:${view.status}`));

      const payload = {
        userId: 'u1',
        userRole: 'PARTICIPANT',
        questionId: 'q1',
        mode: 'RUN' as const,
        language: 'python',
        code: 'print(42)',
        testCases: [],
        timeLimitMs: 1000,
        memoryLimitMb: 64,
      };

      const first = queue.enqueue(payload);
      const dup = queue.enqueue(payload);
      expect(first.deduplicated).toBe(false);
      expect(dup.deduplicated).toBe(true);
      expect(dup.job.jobId).toBe(first.job.jobId);

      // Owner can cancel; other user gets 403
      expect(() => queue.cancelJobForUser(first.job.jobId, 'intruder', 'PARTICIPANT')).toThrow(/Access denied/i);
      const cancelled = queue.cancelJobForUser(first.job.jobId, 'u1', 'PARTICIPANT');
      expect(cancelled).toEqual({ cancelled: true, status: 'CANCELLED' });
      expect(queue.claimNextJob('w1')).toBeNull();
      expect(events.some((e) => e.endsWith(':CANCELLED'))).toBe(true);
      await queue.shutdown(100);
    });

    it('recovers crashed/stale worker jobs with bounded retries and marks terminal FAILED after maxRetries', async () => {
      const queue = new ExecutionQueueService({
        config: { workerMode: 'remote', maxRetries: 1, staleJobLeaseMs: 100 },
        enableMaintenanceTimers: false,
      });

      const enq = queue.enqueue({
        userId: 'u1',
        userRole: 'PARTICIPANT',
        questionId: 'q1',
        mode: 'RUN',
        language: 'cpp',
        code: 'int main(){}',
        testCases: [],
        timeLimitMs: 1000,
        memoryLimitMb: 64,
      });

      // Attempt 1: worker claims then dies without heartbeat
      const c1 = queue.claimNextJob('dead-worker-1')!;
      expect(c1.attempt).toBe(1);
      expect(queue.getJobRecord(enq.job.jobId)?.status).toBe('COMPILING');

      // Advance past lease timeout -> reaper re-queues it
      const recovered = queue.reapStaleJobs(Date.now() + 500);
      expect(recovered).toBe(1);
      expect(queue.getJobRecord(enq.job.jobId)?.status).toBe('QUEUED');

      // Attempt 2: second worker also fails -> exceeds maxRetries=1 -> FAILED
      const c2 = queue.claimNextJob('dead-worker-2')!;
      expect(c2.attempt).toBe(2);
      queue.failClaimedJob('dead-worker-2', c2.jobId, 'Worker OOM killed', true);
      expect(queue.getJobRecord(enq.job.jobId)?.status).toBe('FAILED');
      expect(queue.getMetrics().totalWorkerFailures).toBe(2);
      expect(queue.getMetrics().totalRetried).toBe(1);
      await queue.shutdown(100);
    });

    it('computeScalingRecommendation strictly caps concurrency by RAM and CPU (never unlimited)', () => {
      const renderFree = computeScalingRecommendation({
        availableRamMb: 512,
        cpuCount: 1,
        queueLength: 100,
        avgExecutionMs: 2000,
        activeWorkers: 2,
        configuredMaxConcurrency: 200,
        maxMemoryPerJobMb: 128,
        maxCpuPerJob: 1,
      });
      expect(renderFree.recommendedConcurrency).toBe(1);
      expect(renderFree.shouldScaleOut).toBe(true);
      expect(renderFree.recommendedWorkerInstances).toBeLessThanOrEqual(16);

      const largeNode = computeScalingRecommendation({
        availableRamMb: 8192,
        cpuCount: 8,
        queueLength: 40,
        avgExecutionMs: 1500,
        activeWorkers: 4,
        configuredMaxConcurrency: 6,
        maxMemoryPerJobMb: 128,
        maxCpuPerJob: 1,
      });
      expect(largeNode.recommendedConcurrency).toBe(6);
      expect(largeNode.ramConstrainedCap).toBeGreaterThanOrEqual(6);
    });
  });

  describe('B. Multi-Language Execution, Timeout, Memory & Async HTTP/Socket.IO Integration', () => {
    it('executes Python, C, C++, and Java cleanly through IsolatedRunner with timeout & memory guards', async () => {
      const tc = [{ id: 't1', input: '21', expectedOutput: '42', isPublic: true, weight: 1 }];
      const [py, c, cpp, java] = await Promise.all([
        IsolatedRunner.executeCode('python', 'print(int(input())*2)', tc, 3000, 128),
        IsolatedRunner.executeCode('c', '#include <stdio.h>\nint main(){int x;scanf("%d",&x);printf("%d\\n",x*2);return 0;}', tc, 3000, 128),
        IsolatedRunner.executeCode('cpp', '#include <iostream>\nusing namespace std;\nint main(){int x;cin>>x;cout<<(x*2)<<"\\n";return 0;}', tc, 3000, 128),
        IsolatedRunner.executeCode('java', 'import java.util.*;public class Main{public static void main(String[]a){Scanner s=new Scanner(System.in);System.out.println(s.nextInt()*2);}}', tc, 3000, 128),
      ]);
      expect(py.overallStatus).toBe('ACCEPTED');
      expect(c.overallStatus).toBe('ACCEPTED');
      expect(cpp.overallStatus).toBe('ACCEPTED');
      expect(java.overallStatus).toBe('ACCEPTED');

      const tle = await IsolatedRunner.executeCode('python', 'while True: pass', tc, 400, 128);
      expect(tle.overallStatus).toBe('TIME_LIMIT_EXCEEDED');

      const mle = await IsolatedRunner.executeCode(
        'python',
        'import time\na = bytearray(60*1024*1024)\na[0]=1\ntime.sleep(0.4)\nprint(len(a))',
        tc,
        2500,
        32
      );
      expect(mle.overallStatus).toBe('RUNTIME_ERROR');
      expect(mle.testResults[0].errorMessage).toContain('Memory Limit Exceeded');
    }, 45000);

    it('supports async /run-async + Socket.IO status updates + owner isolation + admin metrics', async () => {
      const sockA: Socket = ioClient(`http://127.0.0.1:${port}`, {
        auth: { token: tokenA },
        transports: ['websocket'],
        reconnection: false,
      });
      const sockB: Socket = ioClient(`http://127.0.0.1:${port}`, {
        auth: { token: tokenB },
        transports: ['websocket'],
        reconnection: false,
      });

      const eventsA: ExecutionJobPublicView[] = [];
      const eventsB: ExecutionJobPublicView[] = [];
      sockA.on('execution:status', (ev) => eventsA.push(ev));
      sockB.on('execution:status', (ev) => eventsB.push(ev));

      await Promise.all([
        new Promise<void>((r) => sockA.on('connect', () => r())),
        new Promise<void>((r) => sockB.on('connect', () => r())),
      ]);

      const runRes = await request(app)
        .post(`/api/questions/${codingQId}/run-async`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ language: 'python', code: 'a,b=map(int,input().split())\nprint(a+b)' });

      expect(runRes.status).toBe(202);
      const jobId = runRes.body.data.jobId as string;
      expect(jobId).toBeTruthy();

      // User B MUST NOT see or cancel User A's job
      const bGet = await request(app)
        .get(`/api/execution/jobs/${jobId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bGet.status).toBe(403);
      const bDel = await request(app)
        .delete(`/api/execution/jobs/${jobId}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(bDel.status).toBe(403);

      // Wait for completion via polling fallback
      let finalJob: any = null;
      for (let i = 0; i < 40; i++) {
        const poll = await request(app)
          .get(`/api/execution/jobs/${jobId}`)
          .set('Authorization', `Bearer ${tokenA}`);
        expect(poll.status).toBe(200);
        finalJob = poll.body.data.job;
        if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(finalJob.status)) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(finalJob?.status).toBe('COMPLETED');
      expect(finalJob?.data?.overallStatus).toBe('ACCEPTED');
      expect(finalJob?.data?.testResults?.every((t: any) => t.isPublic === true)).toBe(true);

      // Socket isolation: A got updates for jobId, B got NONE
      await new Promise((r) => setTimeout(r, 100));
      expect(eventsA.some((e) => e.jobId === jobId && e.status === 'COMPLETED')).toBe(true);
      expect(eventsB.some((e) => e.jobId === jobId)).toBe(false);

      // Admin metrics endpoint protected
      const partMetrics = await request(app)
        .get('/api/execution/metrics')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(partMetrics.status).toBe(403);

      const adminMetrics = await request(app)
        .get('/api/execution/metrics')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminMetrics.status).toBe(200);
      expect(adminMetrics.body.data.metrics.totalCompleted).toBeGreaterThanOrEqual(1);
      expect(adminMetrics.body.data.metrics.scalingRecommendation).toBeDefined();

      sockA.disconnect();
      sockB.disconnect();
    }, 20000);

    it('persists async /submit-async optimization submission, locks question, and hides score/hidden tests', async () => {
      const subRes = await request(app)
        .post(`/api/questions/${optQId}/submit-async`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ language: 'python', code: 'print(int(input()) * 2)' });

      expect(subRes.status).toBe(202);
      const jobId = subRes.body.data.jobId as string;

      let job: any = null;
      for (let i = 0; i < 40; i++) {
        const poll = await request(app)
          .get(`/api/execution/jobs/${jobId}`)
          .set('Authorization', `Bearer ${tokenA}`);
        job = poll.body.data.job;
        if (['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(job.status)) break;
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(job?.status).toBe('COMPLETED');
      expect(job?.data?.status).toBe('SUBMITTED');
      expect(job?.data?.isQuestionSubmitted).toBe(true);
      expect(job?.data?.score).toBeUndefined();
      expect(job?.data?.testResults).toBeUndefined();

      // DB record holds authoritative score & evaluation metadata
      const dbSub = await prisma.submission.findFirst({ where: { userId: userAId, questionId: optQId } });
      expect(dbSub).not.toBeNull();
      expect(dbSub?.status).toBe('ACCEPTED');
      expect(dbSub?.score).toBeGreaterThan(0);

      // Re-submit blocked with 409 QUESTION_ALREADY_SUBMITTED
      const dupSub = await request(app)
        .post(`/api/questions/${optQId}/submit-async`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ language: 'python', code: 'print(0)' });
      expect(dupSub.status).toBe(409);
      expect(dupSub.body.code).toBe('QUESTION_ALREADY_SUBMITTED');
    }, 20000);

    it('rejects unauthenticated internal worker requests cleanly', async () => {
      const prev = process.env.WORKER_SHARED_SECRET;
      process.env.WORKER_SHARED_SECRET = 'test-shared-worker-secret-123456';
      try {
        const noAuth = await request(app).post('/api/internal/worker/claim').send({ workerId: 'w1' });
        expect(noAuth.status).toBe(401);

        const badAuth = await request(app)
          .post('/api/internal/worker/claim')
          .set('Authorization', 'Bearer wrong-secret-value-000')
          .send({ workerId: 'w1' });
        expect(badAuth.status).toBe(403);

        const okAuth = await request(app)
          .post('/api/internal/worker/claim')
          .set('Authorization', 'Bearer test-shared-worker-secret-123456')
          .send({ workerId: 'w1' });
        expect([200, 204]).toContain(okAuth.status);
      } finally {
        if (prev === undefined) delete process.env.WORKER_SHARED_SECRET;
        else process.env.WORKER_SHARED_SECRET = prev;
      }
    });
  });
});
