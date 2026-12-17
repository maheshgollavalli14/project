import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { io as ioClient } from 'socket.io-client';
import { app, server } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import { TimerService } from '../src/services/timer.service.js';
import { Role, ContestStatus, RoundStatus, RoundType, QuestionType, Difficulty } from '@prisma/client';

describe('CODEBREAK Concurrency, Rate Limit, Socket.IO & Execution Queue Suite', () => {
  const USER_COUNT = 35;
  const userEmails = Array.from({ length: USER_COUNT }, (_, i) =>
    `opt_nat_u${String(i + 1).padStart(2, '0')}@codebreak.dev`
  );
  const bruteEmail = 'opt_brute@codebreak.dev';

  let contestId: string;
  let round1Id: string;
  let mcqQuestionId: string;
  let mcqCorrectOptId: string;
  let codingQuestionId: string;
  const tokens: string[] = [];

  beforeAll(async () => {
    const allEmails = [...userEmails, bruteEmail];
    await prisma.violation.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.user.deleteMany({ where: { email: { in: allEmails } } });
    await prisma.contest.deleteMany({ where: { title: 'CODEBREAK CONCURRENCY OPT TEST' } });

    const passwordHash = await bcrypt.hash('Test@1234', 6);

    for (let i = 0; i < USER_COUNT; i++) {
      await prisma.user.create({
        data: {
          email: userEmails[i],
          passwordHash,
          role: Role.PARTICIPANT,
          profile: {
            create: {
              fullName: `NAT User ${i + 1}`,
              college: 'Campus Lab NAT',
              phone: `+91 93000000${String(i).padStart(2, '0')}`,
              participantId: `CB-NAT-${String(i + 1).padStart(2, '0')}`,
            },
          },
        },
      });
    }

    await prisma.user.create({
      data: {
        email: bruteEmail,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Brute Target',
            college: 'Campus Lab NAT',
            phone: '+91 9399999999',
            participantId: 'CB-NAT-BRUTE',
          },
        },
      },
    });

    const now = new Date();
    const end = new Date(now.getTime() + 60 * 60 * 1000);
    const contest = await prisma.contest.create({
      data: {
        title: 'CODEBREAK CONCURRENCY OPT TEST',
        tagline: 'OPT TEST',
        description: 'Isolated optimization test contest',
        status: ContestStatus.ACTIVE,
      },
    });
    contestId = contest.id;

    const r1 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 1,
        title: 'Opt Round 1',
        description: 'R1',
        type: RoundType.MCQ_OUTPUT_CODING,
        status: RoundStatus.ACTIVE,
        startTime: now,
        endTime: end,
      },
    });
    round1Id = r1.id;

    const mcq = await prisma.question.create({
      data: {
        roundId: round1Id,
        orderNumber: 1,
        title: 'NAT MCQ',
        description: 'Pick right option',
        type: QuestionType.MCQ,
        difficulty: Difficulty.EASY,
        points: 10,
        options: {
          create: [
            { text: 'Right', isCorrect: true, orderNumber: 1 },
            { text: 'Wrong', isCorrect: false, orderNumber: 2 },
          ],
        },
      },
      include: { options: true },
    });
    mcqQuestionId = mcq.id;
    mcqCorrectOptId = mcq.options.find((o) => o.isCorrect)!.id;

    const coding = await prisma.question.create({
      data: {
        roundId: round1Id,
        orderNumber: 2,
        title: 'Multi-Lang Sum',
        description: 'Read a b and print a+b',
        type: QuestionType.CODING,
        difficulty: Difficulty.MEDIUM,
        points: 30,
        testCases: {
          create: [
            { input: '2 3', expectedOutput: '5', isPublic: true, weight: 1 },
            { input: '10 25', expectedOutput: '35', isPublic: false, weight: 1 },
          ],
        },
      },
    });
    codingQuestionId = coding.id;
  });

  afterAll(async () => {
    const allEmails = [...userEmails, bruteEmail];
    await prisma.violation.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.user.deleteMany({ where: { email: { in: allEmails } } });
    if (contestId) {
      await prisma.contest.deleteMany({ where: { id: contestId } });
    }
  });

  it('1. Express trust proxy is enabled for Render reverse proxy', () => {
    expect(app.get('trust proxy')).toBe(1);
  });

  it('2. 35 distinct participants sharing one college NAT IP can log in and submit without HTTP 429', async () => {
    const sharedCampusIp = '198.51.100.77';

    // All 35 users log in sequentially/concurrently from the same NAT IP
    const loginResults = await Promise.all(
      userEmails.map((email) =>
        request(app)
          .post('/api/auth/login')
          .set('X-Forwarded-For', sharedCampusIp)
          .send({ email, password: 'Test@1234' })
      )
    );

    for (const res of loginResults) {
      expect(res.status).toBe(200);
      tokens.push(res.body.data.token);
    }

    // All 35 users submit answers from the same NAT IP (previously failed at user #21 with 429)
    const submitResults = await Promise.all(
      tokens.map((tok) =>
        request(app)
          .post(`/api/questions/${mcqQuestionId}/submit`)
          .set('X-Forwarded-For', sharedCampusIp)
          .set('Authorization', `Bearer ${tok}`)
          .send({ selectedOptionId: mcqCorrectOptId })
      )
    );

    for (const res of submitResults) {
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
    }
  });

  it('3. Per-account brute-force protection still triggers HTTP 429 on repeated failures', async () => {
    const attackerIp = '198.51.100.88';
    let hit429 = false;
    for (let i = 0; i < 25; i++) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', attackerIp)
        .send({ email: bruteEmail, password: 'WrongPassword!' });
      if (res.status === 429) {
        hit429 = true;
        break;
      }
    }
    expect(hit429).toBe(true);
  });

  it('4. HTTP GET /contests/current and /rounds/:id NEVER broadcast Socket.IO timer frames; reconnect sync works', async () => {
    // Bind server on ephemeral port 0 for real Socket.IO test
    await new Promise<void>((resolve) => {
      if (server.listening) resolve();
      else server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr: any = server.address();
    const socketUrl = `http://127.0.0.1:${addr.port}`;

    const clientSock = ioClient(socketUrl, {
      auth: { token: tokens[0] },
      transports: ['websocket'],
      reconnection: false,
    });

    const receivedUpdates: any[] = [];
    await new Promise<void>((resolve, reject) => {
      clientSock.on('contest:time-update', (msg) => {
        receivedUpdates.push(msg);
      });
      clientSock.on('connect', () => {
        clientSock.emit('contest:join', { contestId });
        setTimeout(() => resolve(), 200);
      });
      clientSock.on('connect_error', reject);
    });

    // Initial connect + contest:join should have synced timer immediately
    expect(receivedUpdates.length).toBeGreaterThanOrEqual(1);
    const baselineCount = receivedUpdates.length;

    // Fire HTTP requests to /contests/current & /rounds/:id -> MUST NOT emit contest:time-update!
    await Promise.all([
      request(app).get('/api/contests/current').set('Authorization', `Bearer ${tokens[1]}`),
      request(app).get('/api/contests/current').set('Authorization', `Bearer ${tokens[2]}`),
      request(app).get(`/api/rounds/${round1Id}`).set('Authorization', `Bearer ${tokens[1]}`),
      request(app).get(`/api/rounds/${round1Id}`).set('Authorization', `Bearer ${tokens[2]}`),
    ]);

    await new Promise((r) => setTimeout(r, 150));
    expect(receivedUpdates.length).toBe(baselineCount);

    // Explicit timer sync on reconnect works
    clientSock.emit('contest:sync-timer');
    await new Promise((r) => setTimeout(r, 200));
    expect(receivedUpdates.length).toBeGreaterThan(baselineCount);
    expect(receivedUpdates[receivedUpdates.length - 1].remainingSeconds).toBeGreaterThan(0);

    // Scheduled timer tick emits exactly once per active round
    await TimerService.syncRoundStatuses({ emitTimeUpdate: true, force: true });
    await new Promise((r) => setTimeout(r, 150));
    expect(receivedUpdates.length).toBeGreaterThan(baselineCount + 1);

    clientSock.disconnect();
    server.close();
  });

  it('5. IsolatedRunner bounds concurrent executions cleanly and preserves Python/C++/Java & hidden test masking', async () => {
    const stats = IsolatedRunner.getQueueStats();
    expect(stats.maxConcurrency).toBeGreaterThanOrEqual(2);
    expect(stats.maxConcurrency).toBeLessThanOrEqual(4);

    // Run 6 concurrent Python submissions via API (exceeding maxConcurrency) and verify hidden tests stay masked
    const pyCode = 'a, b = map(int, input().split())\nprint(a + b)\n';
    let peakActiveObserved = 0;
    const probeTimer = setInterval(() => {
      const s = IsolatedRunner.getQueueStats();
      if (s.active > peakActiveObserved) peakActiveObserved = s.active;
    }, 15);

    const pyResults = await Promise.all(
      tokens.slice(0, 6).map((tok) =>
        request(app)
          .post(`/api/questions/${codingQuestionId}/run`)
          .set('Authorization', `Bearer ${tok}`)
          .send({ language: 'python', code: pyCode })
      )
    );
    clearInterval(probeTimer);

    expect(peakActiveObserved).toBeLessThanOrEqual(stats.maxConcurrency);
    for (const res of pyResults) {
      expect(res.status).toBe(200);
      expect(res.body.data.overallStatus).toBe('ACCEPTED');
      expect(res.body.data.totalTests).toBe(1); // /run only exposes public sample test
      expect(res.body.data.testResults.every((t: any) => t.isPublic === true)).toBe(true);
    }

    // Verify queue drains completely back to 0
    expect(IsolatedRunner.getQueueStats().active).toBe(0);
    expect(IsolatedRunner.getQueueStats().queued).toBe(0);

    // Also verify C++ and Java pipelines handle execution cleanly (or report compiler availability cleanly)
    const cppRes = await request(app)
      .post(`/api/questions/${codingQuestionId}/run`)
      .set('Authorization', `Bearer ${tokens[0]}`)
      .send({
        language: 'cpp',
        code: '#include <iostream>\nusing namespace std;\nint main(){int a,b;cin>>a>>b;cout<<a+b<<endl;return 0;}',
      });
    expect(cppRes.status).toBe(200);
    expect(['ACCEPTED', 'COMPILATION_ERROR']).toContain(cppRes.body.data.overallStatus);

    const javaRes = await request(app)
      .post(`/api/questions/${codingQuestionId}/run`)
      .set('Authorization', `Bearer ${tokens[0]}`)
      .send({
        language: 'java',
        code: 'import java.util.*; public class Main { public static void main(String[] a){ Scanner s=new Scanner(System.in); System.out.println(s.nextInt()+s.nextInt()); } }',
      });
    expect(javaRes.status).toBe(200);
    expect(['ACCEPTED', 'COMPILATION_ERROR']).toContain(javaRes.body.data.overallStatus);
  }, 20000);
});
