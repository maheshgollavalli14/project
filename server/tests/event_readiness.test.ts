import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { signToken } from '../src/utils/jwt.js';
import { RoundCloserService } from '../src/services/roundCloser.service.js';
import { ExecutionQueueService, executionQueueService } from '../src/services/execution/executionQueue.service.js';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import { isUserIsolationAvailable } from '../src/services/execution/sandbox.js';
import { SNAPSHOT_KEY } from '../src/services/leaderboardFreeze.service.js';

/** One regression test for every problem found in the pre-event review */
describe('Event readiness', () => {
  const tag = `ready_${Date.now()}`;
  let contestId: string;
  const roundIds: string[] = [];
  let questionId: string;
  let admin: string;
  const users: Record<string, { id: string; token: string }> = {};
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const minutes = (n: number) => new Date(Date.now() + n * 60_000);
  const DOUBLE = 'print(int(input())*2)';

  async function makeUser(name: string, role: 'ADMIN' | 'PARTICIPANT' = 'PARTICIPANT') {
    const email = `${tag}_${name}@test.dev`;
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash: 'x',
        role,
        profile: { create: { fullName: name, college: 'C', phone: '1', participantId: `${tag}_${name}` } },
        sessions: { create: { expiresAt: minutes(60) } },
      },
      include: { sessions: true },
    });
    return { id: user.id, token: signToken({ userId: user.id, email, role, sessionId: user.sessions[0].id }) };
  }

  const setRound = (i: number, status: 'ACTIVE' | 'COMPLETED', endTime: Date) =>
    prisma.contestRound.update({ where: { id: roundIds[i] }, data: { status, startTime: minutes(-30), endTime } });

  beforeAll(async () => {
    const contest = await prisma.contest.create({ data: { title: tag, description: 'd', status: 'ACTIVE' } });
    contestId = contest.id;
    for (const n of [1, 2, 3]) {
      const r = await prisma.contestRound.create({
        data: {
          contestId,
          roundNumber: n,
          title: `R${n}`,
          description: 'd',
          type: 'FINAL_CODING',
          status: 'ACTIVE',
          startTime: minutes(-30),
          endTime: minutes(30),
        },
      });
      roundIds.push(r.id);
    }
    const q = await prisma.question.create({
      data: {
        roundId: roundIds[0],
        title: 'Double it',
        description: 'd',
        type: 'CODING',
        points: 40,
        initialCode: 'print(input())',
        testCases: {
          create: [
            { input: '0', expectedOutput: '0', isPublic: true, weight: 1 },
            { input: '4', expectedOutput: '8', weight: 3 },
          ],
        },
      },
    });
    questionId = q.id;
    admin = (await makeUser('admin', 'ADMIN')).token;
    for (const n of ['ann', 'bob', 'cat', 'dan']) users[n] = await makeUser(n);
  });

  beforeEach(async () => {
    await prisma.submission.deleteMany({ where: { roundId: { in: roundIds } } });
    await prisma.score.deleteMany({ where: { contestId } });
    await prisma.savedCode.deleteMany({ where: { questionId } });
    await prisma.violation.deleteMany({ where: { contestId } });
    await prisma.participantRoundProgress.deleteMany({ where: { roundId: { in: roundIds } } });
    await setRound(0, 'ACTIVE', minutes(30));
    await setRound(1, 'ACTIVE', minutes(30));
  });

  afterAll(async () => {
    await prisma.contestSetting.deleteMany({
      where: { key: { in: [SNAPSHOT_KEY, 'LEADERBOARD_FROZEN', 'REGISTRATION_OPEN'] } },
    });
    await prisma.contest.delete({ where: { id: contestId } });
    await prisma.user.deleteMany({ where: { email: { startsWith: tag } } });
  });

  const score = (name: string, round: number, points: number) =>
    prisma.score.create({ data: { contestId, roundId: roundIds[round], userId: users[name].id, points } });

  async function seedScores() {
    await score('ann', 0, 90);
    await score('ann', 1, 85);
    await score('bob', 0, 70);
    await score('bob', 1, 70);
    await score('cat', 0, 80);
    await score('dan', 0, 65);
    await score('dan', 1, 65);
  }

  it('qualifies by the combined Round 1 + Round 2 total, with exactly N people', async () => {
    await seedScores();
    for (const cutoffCount of [3, 2]) {
      const res = await request(app)
        .post('/api/admin/qualification/calculate')
        .set(auth(admin))
        .send({ contestId, cutoffCount });
      expect(res.status).toBe(200);
      const qualified = await prisma.score.findMany({
        where: { contestId, isQualified: true },
        distinct: ['userId'],
        select: { userId: true },
      });
      const expected = ['ann', 'bob', 'dan'].slice(0, cutoffCount).map((n) => users[n].id);
      expect(qualified.map((q) => q.userId).sort()).toEqual(expected.sort());
    }
  });

  it('shows each participant once, with a total, and really freezes for the public', async () => {
    await seedScores();
    const board = async (token?: string) => {
      const req = request(app).get(`/api/leaderboard?contestId=${contestId}`);
      const res = await (token ? req.set(auth(token)) : req);
      return res.body.data.entries.map((e: any) => [e.name, e.points]);
    };
    const live = [['ann', 175], ['bob', 140], ['dan', 130], ['cat', 80]];
    expect(await board()).toEqual(live);

    const freeze = (value: string) =>
      request(app).patch('/api/admin/settings').set(auth(admin)).send({ settings: [{ key: 'LEADERBOARD_FROZEN', value }] });
    await freeze('true');
    await board(); // first public view fixes the snapshot for this contest
    await prisma.score.updateMany({ where: { userId: users.cat.id }, data: { points: 999 } });
    expect(await board()).toEqual(live);
    expect(await board(users.ann.token)).toEqual(live);
    expect((await board(admin))[0]).toEqual(['cat', 999]);
    const settings = await request(app).get('/api/admin/settings').set(auth(admin));
    expect(settings.body.data.settings.some((s: any) => s.key === SNAPSHOT_KEY)).toBe(false);
    await freeze('false');
    expect((await board())[0]).toEqual(['cat', 999]);
  });

  it('grades saved work when time runs out, and refuses anything later', async () => {
    const { id: userId, token } = users.ann;
    await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token)).expect(200);
    await request(app).post(`/api/questions/${questionId}/save`).set(auth(token)).send({ code: DOUBLE, language: 'python' }).expect(200);

    await setRound(0, 'COMPLETED', new Date(Date.now() - 10_000));
    const late = await request(app).post(`/api/questions/${questionId}/save`).set(auth(token)).send({ code: 'late', language: 'python' });
    expect(late.body.code).toBe('ROUND_CLOSED');
    const finalize = await request(app).post(`/api/rounds/${roundIds[0]}/finalize`).set(auth(token));
    expect(finalize.body.code).toBe('ROUND_CLOSED');

    const blocked = await request(app).post('/api/admin/qualification/calculate').set(auth(admin)).send({ contestId, cutoffCount: 1 });
    expect(blocked.body.code).toBe('GRADING_IN_PROGRESS');

    // The background tick may have started already, so wait for the outcome instead of the return value
    for (let i = 0; i < 40; i++) {
      await RoundCloserService.sweep();
      const p = await prisma.participantRoundProgress.findFirst({ where: { userId, roundId: roundIds[0] } });
      if (p?.status === 'SUBMITTED') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const total = await prisma.score.findFirst({ where: { userId, roundId: roundIds[0] } });
    expect(total?.points).toBe(40);
  }, 30000);

  it('never turns a judge failure into a zero: the round stays locked and is graded later', async () => {
    const { id: userId, token } = users.bob;
    await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token));
    await request(app).post(`/api/questions/${questionId}/save`).set(auth(token)).send({ code: DOUBLE, language: 'python' });

    const real = executionQueueService.runAndWait;
    executionQueueService.runAndWait = async () => {
      throw new Error('judge offline');
    };
    try {
      await request(app).post(`/api/rounds/${roundIds[0]}/finalize`).set(auth(token)).expect(200);
      const p = await prisma.participantRoundProgress.findFirst({ where: { userId, roundId: roundIds[0] } });
      expect(p?.status).toBe('LOCKED');
      expect(await prisma.submission.count({ where: { userId, roundId: roundIds[0] } })).toBe(0);
    } finally {
      executionQueueService.runAndWait = real;
    }
    for (let i = 0; i < 40; i++) {
      await RoundCloserService.sweep();
      const p = await prisma.participantRoundProgress.findFirst({ where: { userId, roundId: roundIds[0] } });
      if (p?.status === 'SUBMITTED') break;
      await new Promise((r) => setTimeout(r, 250));
    }
    expect((await prisma.score.findFirst({ where: { userId, roundId: roundIds[0] } }))?.points).toBe(40);
  }, 30000);

  it('rejects unchanged starter code and weighs tests as configured', async () => {
    const send = (code: string) =>
      request(app).post(`/api/questions/${questionId}/submit`).set(auth(users.cat.token)).send({ code, language: 'python' });
    expect((await send('print(input())  \n')).body.code).toBe('STARTER_UNCHANGED');
    await send('print(int(input()))').expect(201); // passes only the weight-1 test out of 4
    expect((await prisma.score.findFirst({ where: { userId: users.cat.id } }))?.points).toBe(10);
  });

  it('lets an admin unlock a round with a clean slate, and disqualify or reinstate', async () => {
    const { id, token } = users.dan;
    await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token)).expect(200);
    await prisma.violation.createMany({
      data: [1, 2].map(() => ({ userId: id, contestId, roundId: roundIds[0], type: 'TAB_SWITCH' as const, createdAt: minutes(-5) })),
    });
    const violate = () =>
      request(app).post('/api/violations').set(auth(token)).send({ contestId, roundId: roundIds[0], type: 'TAB_SWITCH' });
    expect((await violate()).body.data.isLocked).toBe(true);
    await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token)).expect(403);

    const url = `/api/admin/participants/${id}/rounds/${roundIds[0]}/unlock`;
    await request(app).post(url).set(auth(token)).expect(403);
    await request(app).post(url).set(auth(admin)).expect(200);
    const reopened = await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token)).expect(200);
    expect(reopened.body.data.round.tabSwitchCount).toBe(0);
    await new Promise((r) => setTimeout(r, 1600)); // past the duplicate-event window
    const again = await violate();
    expect(again.body.data.tabSwitchCount).toBe(1);
    expect(again.body.data.isLocked).toBe(false);

    await score('dan', 1, 500);
    const dq = (disqualified: boolean) =>
      request(app).post(`/api/admin/participants/${id}/disqualify`).set(auth(admin)).send({ disqualified, reason: 'test' });
    await dq(true).expect(200);
    await request(app).get(`/api/rounds/${roundIds[0]}`).set(auth(token)).expect(401);
    const board = await request(app).get(`/api/leaderboard?contestId=${contestId}`);
    expect(board.body.data.entries.some((e: any) => e.name === 'dan')).toBe(false);
    await dq(false).expect(200);
  });

  it('enforces closed registration and ignores made-up payments', async () => {
    const register = (n: string) =>
      request(app).post('/api/auth/register').send({
        fullName: 'Test Person',
        college: 'College',
        email: `${tag}_${n}@test.dev`,
        phone: '9999999999',
        password: 'secret1',
        confirmPassword: 'secret1',
        paymentTransactionId: 'I-MADE-THIS-UP',
      });
    const setOpen = (value: string) =>
      request(app).patch('/api/admin/settings').set(auth(admin)).send({ settings: [{ key: 'REGISTRATION_OPEN', value }] });
    await setOpen('false');
    expect((await register('late')).body.code).toBe('REGISTRATION_CLOSED');
    await setOpen('true');
    const ok = await register('intime');
    expect(ok.status).toBe(201);
    expect(ok.body.data.user.profile.participantId).toMatch(/^CB-IND-\d{6}$/);
    expect(await prisma.payment.count({ where: { transactionId: 'I-MADE-THIS-UP' } })).toBe(0);
  });

  it('absorbs a rush of 150 submissions without rejecting anyone', async () => {
    const queue = new ExecutionQueueService({ config: { maxConcurrentExecutions: 2 }, runner: async (p) => {
      await new Promise((r) => setTimeout(r, 20));
      return { overallStatus: 'ACCEPTED', score: 1, totalScore: 1, runtimeMs: 20, memoryKb: 1, passedTests: 1, totalTests: p.testCases.length, testResults: [] };
    } });
    const results = await Promise.all(
      Array.from({ length: 150 }, (_, i) =>
        queue.runAndWait({ userId: `u${i}`, userRole: 'PARTICIPANT', questionId: 'q', mode: 'SUBMIT', language: 'python', code: 'x', testCases: [], timeLimitMs: 1000, memoryLimitMb: 64 })
      )
    );
    expect(results.every((r) => r.overallStatus === 'ACCEPTED')).toBe(true);
    await queue.shutdown(0);
  });

  it.skipIf(!isUserIsolationAvailable())('keeps participant code away from secrets, other runs and the background', async () => {
    const run = async (code: string) =>
      (await IsolatedRunner.executeCode('python', code, [{ id: '1', input: '', expectedOutput: '', isPublic: true, weight: 1 }], 2000, 128))
        .testResults[0].actualOutput || '';
    expect(await run(`import os\nprint(open('/proc/%d/environ' % os.getppid(),'rb').read())`)).toContain('PermissionError');
    expect(await run('import os\nprint(os.getuid())')).toMatch(/^610\d\d$/);
    expect(await run(`import os\nprint(os.listdir('${process.env.TMPDIR || '/tmp'}/codebreak_runner'))`)).toContain('PermissionError');
    const marker = `9${Date.now() % 100000}`;
    await run(`import subprocess\nsubprocess.Popen(['sleep','${marker}'],start_new_session=True)\nopen('/tmp/leak_${marker}','w').write('answer')`);
    expect(await run(`import os\nprint(sum('sleep\\0${marker}' in open('/proc/'+p+'/cmdline').read() for p in os.listdir('/proc') if p.isdigit() and os.path.exists('/proc/'+p+'/cmdline')), os.path.exists('/tmp/leak_${marker}'))`)).toBe('0 False');
    // A fork bomb must end quickly and leave the judge usable
    await run('import os\nwhile True:\n    try: os.fork()\n    except OSError: pass');
    expect(await run('print("alive")')).toBe('alive');
  }, 30000);
});
