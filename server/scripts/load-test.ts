/**
 * CODEBREAK Multi-Stage Concurrency Load Test (Stages: 70, 100, 150, 200)
 *
 * SAFETY: Strictly refuses to run unless DATABASE_URL points to localhost/127.0.0.1!
 * Never run against production Supabase.
 */
import bcrypt from 'bcryptjs';
import os from 'os';
import { app, server } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { executionQueueService } from '../src/services/execution/executionQueue.service.js';
import { ContestStatus, Difficulty, QuestionType, Role, RoundStatus, RoundType } from '@prisma/client';

const dbUrl = process.env.DATABASE_URL || '';
if (!/^postgres(ql)?:\/\/[^@]*@(127\.0\.0\.1|localhost)(:|\/)/i.test(dbUrl)) {
  console.error('❌ REFUSING TO RUN LOAD TEST: DATABASE_URL must point to localhost/127.0.0.1 disposable DB.');
  process.exit(1);
}

const STAGES = (process.env.LOAD_STAGES || '70,100,150,200')
  .split(',')
  .map((s) => Math.floor(Number(s.trim())))
  .filter((n) => Number.isFinite(n) && n > 0);

const EXEC_SAMPLE_LIMIT = Number(process.env.EXEC_SAMPLE_LIMIT || 0); // 0 = full stage burst (70/100/150/200 real executions)
const EXEC_POLL_TIMEOUT_TRIES = Math.max(240, Number(process.env.EXEC_POLL_TIMEOUT_TRIES || 600));

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

async function timedFetch(url: string, init?: RequestInit) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, init);
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, latencyMs: performance.now() - t0, body };
  } catch (err: any) {
    return { ok: false, status: 0, latencyMs: performance.now() - t0, body: { error: err?.message } };
  }
}

async function main() {
  const contestTitle = 'CODEBREAK LOAD TEST DISPOSABLE';
  const emailPrefix = 'load_test_p_';
  const password = 'LoadTest@123';

  // Start server on ephemeral local port
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as any).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const maxStage = Math.max(...STAGES);
  console.log(`\n=== CODEBREAK Load Test Harness ===`);
  console.log(`Host: ${os.cpus().length} CPUs, ${Math.round(os.totalmem() / 1024 / 1024)} MB RAM`);
  console.log(
    `Stages: ${STAGES.join(', ')} concurrent participants (Exec burst: ${EXEC_SAMPLE_LIMIT > 0 ? `capped at ${EXEC_SAMPLE_LIMIT}/stage` : 'FULL stage count'})`
  );
  console.log(`Queue config:`, executionQueueService.getConfig());

  // Clean prior load-test rows
  await prisma.submission.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.score.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.userSession.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: emailPrefix } } });
  await prisma.contest.deleteMany({ where: { title: contestTitle } });

  const hash = await bcrypt.hash(password, 6);
  const now = Date.now();
  const contest = await prisma.contest.create({
    data: {
      title: contestTitle,
      description: 'Disposable load test contest',
      status: ContestStatus.ACTIVE,
      rounds: {
        create: [
          {
            roundNumber: 1,
            title: 'Load R1 Jumbled',
            description: 'R1',
            type: RoundType.DEBUGGING_JUMBLED,
            status: RoundStatus.ACTIVE,
            startTime: new Date(now - 60_000),
            endTime: new Date(now + 3600_000),
            durationMinutes: 45,
          },
          {
            roundNumber: 2,
            title: 'Load R2 Optimization',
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
  const round1Id = contest.rounds.find((r) => r.roundNumber === 1)!.id;
  const q = await prisma.question.create({
    data: {
      roundId: round1Id,
      orderNumber: 1,
      title: 'Load Sum',
      description: 'Add two ints',
      type: QuestionType.DEBUGGING,
      difficulty: Difficulty.EASY,
      points: 10,
      timeLimitMs: 3000,
      memoryLimitMb: 128,
      testCases: {
        create: [
          { input: '12 30', expectedOutput: '42', isPublic: true, weight: 1 },
          { input: '1 2', expectedOutput: '3', isPublic: false, weight: 1 },
        ],
      },
    },
  });

  // Pre-create participants
  const emails: string[] = [];
  for (let i = 1; i <= maxStage; i++) {
    const email = `${emailPrefix}${i}@codebreak.dev`;
    emails.push(email);
    await prisma.user.create({
      data: {
        email,
        passwordHash: hash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: `Load User ${i}`,
            college: 'Load Lab',
            phone: `90000${String(i).padStart(5, '0')}`,
            participantId: `CB-LD-${String(i).padStart(3, '0')}`,
          },
        },
      },
    });
  }

  const samples = [
    { language: 'python', code: 'a,b=map(int,input().split())\nprint(a+b)' },
    { language: 'c', code: '#include <stdio.h>\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",a+b);return 0;}' },
    { language: 'cpp', code: '#include <iostream>\nusing namespace std;\nint main(){int a,b;cin>>a>>b;cout<<(a+b)<<"\\n";return 0;}' },
    { language: 'java', code: 'import java.util.*;public class Main{public static void main(String[]a){Scanner s=new Scanner(System.in);System.out.println(s.nextInt()+s.nextInt());}}' },
  ];

  const report: any[] = [];

  for (const stage of STAGES) {
    // Clear active sessions for clean login stage
    await prisma.userSession.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });

    const stageEmails = emails.slice(0, stage);
    // Workload A: Simultaneous Login + Dashboard fetch
    const loginResults = await Promise.all(
      stageEmails.map((email) =>
        timedFetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password }),
        })
      )
    );
    const loginOk = loginResults.filter((r) => r.ok);
    const tokens = loginOk.map((r) => r.body?.data?.token).filter(Boolean) as string[];
    const loginLat = loginResults.map((r) => r.latencyMs);

    const dashResults = await Promise.all(
      tokens.map((tok) =>
        timedFetch(`${baseUrl}/api/contests/current`, {
          headers: { Authorization: `Bearer ${tok}` },
        })
      )
    );
    const dashOk = dashResults.filter((r) => r.ok).length;
    const dashLat = dashResults.map((r) => r.latencyMs);

    // Workload B: Simultaneous async compiler execution enqueue + completion drain
    const execCount = EXEC_SAMPLE_LIMIT > 0 ? Math.min(stage, EXEC_SAMPLE_LIMIT) : stage;
    const cpuStart = process.cpuUsage();
    const wallStartMs = performance.now();
    let peakQueueDepth = 0;
    const probe = setInterval(() => {
      const m = executionQueueService.getMetrics();
      if (m.queueDepth > peakQueueDepth) peakQueueDepth = m.queueDepth;
    }, 25);

    const enqueueResults = await Promise.all(
      tokens.slice(0, execCount).map((tok, idx) => {
        const s = samples[idx % samples.length];
        return timedFetch(`${baseUrl}/api/questions/${q.id}/run-async`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ language: s.language, code: s.code }),
        });
      })
    );

    const acceptedJobs = enqueueResults
      .map((r, i) => ({ tok: tokens[i], jobId: r.body?.data?.jobId, status: r.status }))
      .filter((x) => x.status === 202 && x.jobId);
    const rejectedStatuses: Record<string, number> = {};
    for (const r of enqueueResults) {
      if (r.status !== 202) {
        rejectedStatuses[String(r.status)] = (rejectedStatuses[String(r.status)] || 0) + 1;
      }
    }

    const enqueueLat = enqueueResults.map((r) => r.latencyMs);
    const jobWaitMs: number[] = [];
    const jobCompileMs: number[] = [];
    const jobExecMs: number[] = [];
    const jobDoneStatuses: Record<string, number> = {};

    await Promise.all(
      acceptedJobs.map(async ({ tok, jobId }) => {
        for (let tries = 0; tries < EXEC_POLL_TIMEOUT_TRIES; tries++) {
          const poll = await timedFetch(`${baseUrl}/api/execution/jobs/${jobId}`, {
            headers: { Authorization: `Bearer ${tok}` },
          });
          const j = poll.body?.data?.job;
          if (j && ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'].includes(j.status)) {
            jobDoneStatuses[j.status] = (jobDoneStatuses[j.status] || 0) + 1;
            if (typeof j.queueWaitMs === 'number') jobWaitMs.push(j.queueWaitMs);
            if (typeof j.data?.compilationTimeMs === 'number') jobCompileMs.push(j.data.compilationTimeMs);
            if (typeof j.data?.runtimeMs === 'number') jobExecMs.push(j.data.runtimeMs);
            return;
          }
          await new Promise((r) => setTimeout(r, 200));
        }
        jobDoneStatuses['POLL_TIMEOUT'] = (jobDoneStatuses['POLL_TIMEOUT'] || 0) + 1;
      })
    );

    clearInterval(probe);
    const cpuDelta = process.cpuUsage(cpuStart);
    const wallElapsedMs = Math.max(1, performance.now() - wallStartMs);
    const apiCpuPercent = Number((((cpuDelta.user + cpuDelta.system) / 1000) / wallElapsedMs * 100).toFixed(1));
    const metrics = executionQueueService.getMetrics();
    const row = {
      stage,
      loginSuccess: `${loginOk.length}/${stage}`,
      loginP50Ms: percentile(loginLat, 50),
      loginP95Ms: percentile(loginLat, 95),
      dashSuccess: `${dashOk}/${tokens.length}`,
      dashP50Ms: percentile(dashLat, 50),
      dashP95Ms: percentile(dashLat, 95),
      execEnqueued: `${acceptedJobs.length}/${execCount}`,
      rejectedStatuses,
      enqueueP95Ms: percentile(enqueueLat, 95),
      peakQueueDepth,
      queueWaitP50Ms: percentile(jobWaitMs, 50),
      queueWaitP95Ms: percentile(jobWaitMs, 95),
      compileP50Ms: percentile(jobCompileMs, 50),
      compileP95Ms: percentile(jobCompileMs, 95),
      execP50Ms: percentile(jobExecMs, 50),
      execP95Ms: percentile(jobExecMs, 95),
      drainSeconds: Number((wallElapsedMs / 1000).toFixed(1)),
      apiCpuPercent,
      rssMb: metrics.processRssMb,
      freeRamMb: metrics.systemFreeRamMb,
      workerFailures: metrics.totalWorkerFailures,
      statuses: jobDoneStatuses,
    };
    report.push(row);
    console.log(`\n[STAGE ${stage}]`, JSON.stringify(row));
  }

  console.log('\n=== SUMMARY TABLE ===');
  console.table(
    report.map((r) => ({
      Stage: r.stage,
      Login: r.loginSuccess,
      'Login p95': `${r.loginP95Ms}ms`,
      Dash: r.dashSuccess,
      'Dash p95': `${r.dashP95Ms}ms`,
      ExecQ: r.execEnqueued,
      'Enq p95': `${r.enqueueP95Ms}ms`,
      PeakQ: r.peakQueueDepth,
      'Wait p50/p95': `${r.queueWaitP50Ms}/${r.queueWaitP95Ms}ms`,
      Drain: `${r.drainSeconds}s`,
      'API CPU': `${r.apiCpuPercent}%`,
      RSS: `${r.rssMb}MB`,
    }))
  );

  // Clean up disposable load test data
  await prisma.submission.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.score.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.userSession.deleteMany({ where: { user: { email: { startsWith: emailPrefix } } } });
  await prisma.user.deleteMany({ where: { email: { startsWith: emailPrefix } } });
  await prisma.contest.deleteMany({ where: { id: contest.id } });

  await executionQueueService.shutdown(2000);
  server.close();
  await prisma.$disconnect();
  process.exit(0);
}

main().catch(async (err) => {
  console.error('Load test failed:', err);
  await executionQueueService.shutdown(500).catch(() => {});
  server.close();
  await prisma.$disconnect().catch(() => {});
  process.exit(1);
});
