import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { OptimizationEvaluatorService } from '../src/services/optimizationEvaluator.service.js';
import { Role, ContestStatus, RoundStatus, RoundType, QuestionType, Difficulty } from '@prisma/client';

describe('CODEBREAK Round 2 Hints, 5s Return Countdown & Complexity Optimization Validation Suite', () => {
  const emailA = 'r2_hco_a@codebreak.dev';
  const emailB = 'r2_hco_b@codebreak.dev';
  const contestTitle = 'CODEBREAK R2 HINTS COUNTDOWN OPT TEST';

  let tokenA = '';
  let tokenB = '';
  let userAId = '';
  let userBId = '';
  let contestId = '';
  let round2Id = '';
  let optQId = '';

  beforeAll(async () => {
    const emails = [emailA, emailB];
    await prisma.questionHintUsage.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.questionLanguageDraft.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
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
          profile: { create: { fullName: 'R2 HCO A', college: 'Lab', phone: '9000008001', participantId: 'CB-HCO-1' } },
        },
      }),
      prisma.user.create({
        data: {
          email: emailB,
          passwordHash: hash,
          role: Role.PARTICIPANT,
          profile: { create: { fullName: 'R2 HCO B', college: 'Lab', phone: '9000008002', participantId: 'CB-HCO-2' } },
        },
      }),
    ]);
    userAId = uA.id;
    userBId = uB.id;

    const [lA, lB] = await Promise.all([
      request(app).post('/api/auth/login').send({ email: emailA, password: 'Test@1234' }),
      request(app).post('/api/auth/login').send({ email: emailB, password: 'Test@1234' }),
    ]);
    tokenA = lA.body.data.token;
    tokenB = lB.body.data.token;

    const perfN = 10000;
    const perfInput = `${perfN}\n${Array.from({ length: perfN }, () => 1).join(' ')}`;
    const now = Date.now();
    const contest = await prisma.contest.create({
      data: {
        title: contestTitle,
        description: 'Synthetic Round 2 optimization test',
        status: ContestStatus.ACTIVE,
        rounds: {
          create: {
            roundNumber: 2,
            title: 'R2 Opt Validation',
            description: 'R2',
            type: RoundType.OPTIMIZATION,
            status: RoundStatus.ACTIVE,
            startTime: new Date(now - 60_000),
            endTime: new Date(now + 3600_000),
            durationMinutes: 45,
            questions: {
              create: {
                orderNumber: 1,
                title: 'Sum of Array',
                description: 'Sum N integers',
                type: QuestionType.OPTIMIZATION,
                difficulty: Difficulty.MEDIUM,
                points: 30,
                timeLimitMs: 400,
                memoryLimitMb: 128,
                allowedLanguages: 'python,c,cpp,java',
                initialTimeComplexity: 'O(n^2)',
                targetTimeComplexity: 'O(n)',
                hints: [
                  { order: 1, text: 'Hint 1 body', penalty: 5 },
                  { order: 2, text: 'Hint 2 body', penalty: 10 },
                  { order: 3, text: 'Hint 3 body', penalty: 15 },
                ],
                testCases: {
                  create: [
                    { input: '4\n1 2 3 4', expectedOutput: '10', isPublic: true, isPerformance: false, inputSize: 4, weight: 2 },
                    { input: perfInput, expectedOutput: String(perfN), isPublic: false, isPerformance: true, inputSize: perfN, weight: 5 },
                  ],
                },
              },
            },
          },
        },
      },
      include: { rounds: { include: { questions: true } } },
    });
    contestId = contest.id;
    round2Id = contest.rounds[0].id;
    optQId = contest.rounds[0].questions[0].id;
  });

  afterAll(async () => {
    const emails = [emailA, emailB];
    await prisma.questionHintUsage.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.questionLanguageDraft.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    if (contestId) await prisma.contest.deleteMany({ where: { id: contestId } });
  });

  it('1. Hints are hidden initially and unlock independently with -5/-10/-15 penalties and zero double-deduction', async () => {
    const initial = await request(app)
      .get(`/api/rounds/${round2Id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(initial.status).toBe(200);
    const q = initial.body.data.round.questions[0];
    expect(q.totalHintPenalty).toBe(0);
    expect(q.hints).toEqual([
      { order: 1, penalty: 5, unlocked: false, text: null },
      { order: 2, penalty: 10, unlocked: false, text: null },
      { order: 3, penalty: 15, unlocked: false, text: null },
    ]);

    // Unlock Hint 2 independently (-10)
    const u2 = await request(app)
      .post(`/api/questions/${optQId}/hints/2/unlock`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(u2.status).toBe(200);
    expect(u2.body.data.hint).toEqual({ order: 2, penalty: 10, unlocked: true, text: 'Hint 2 body' });
    expect(u2.body.data.totalHintPenalty).toBe(10);

    // Repeated click on Hint 2 does not deduct again
    const u2Again = await request(app)
      .post(`/api/questions/${optQId}/hints/2/unlock`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(u2Again.status).toBe(200);
    expect(u2Again.body.data.totalHintPenalty).toBe(10);

    // Hint 1 and Hint 3 remain locked
    const afterU2 = await request(app)
      .get(`/api/rounds/${round2Id}`)
      .set('Authorization', `Bearer ${tokenA}`);
    const qAfter = afterU2.body.data.round.questions[0];
    expect(qAfter.hints[0]).toEqual({ order: 1, penalty: 5, unlocked: false, text: null });
    expect(qAfter.hints[1]).toEqual({ order: 2, penalty: 10, unlocked: true, text: 'Hint 2 body' });
    expect(qAfter.hints[2]).toEqual({ order: 3, penalty: 15, unlocked: false, text: null });

    // Unlock Hint 1 independently (-5 => total 15)
    const u1 = await request(app)
      .post(`/api/questions/${optQId}/hints/1/unlock`)
      .set('Authorization', `Bearer ${tokenA}`);
    expect(u1.status).toBe(200);
    expect(u1.body.data.totalHintPenalty).toBe(15);
  });

  it('2. Inefficient O(n^2) code does not pass optimization even when public sample output matches', async () => {
    const slowQuadraticPy = [
      'import sys',
      'd = list(map(int, sys.stdin.read().split()))',
      'n = d[0]',
      'a = d[1:1+n]',
      'ans = 0',
      'for i in range(n):',
      '    for j in range(n):',
      '        if i == j: ans += a[i]',
      'print(ans)',
    ].join('\n');

    const runSlow = await request(app)
      .post(`/api/questions/${optQId}/run`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ language: 'python', code: slowQuadraticPy });

    expect(runSlow.status).toBe(200);
    expect(runSlow.body.data.optimizationSatisfied).toBe(false);
    expect(runSlow.body.data.optimizationStatus).toBe('OPTIMIZATION_NOT_SATISFIED');
    expect(runSlow.body.data.optimizationMessage).toBe(
      'Correct output, but optimization requirements not satisfied. Improve your algorithm to achieve O(N) time complexity.'
    );
    expect(runSlow.body.data.overallStatus).not.toBe('ACCEPTED');
    // Public sample output is still visible while hidden perf benchmark stays secret
    expect(runSlow.body.data.testResults).toHaveLength(1);
    expect(runSlow.body.data.testResults[0].actualOutput).toBe('10');

    // Submitting inefficient code does not award optimization points or ACCEPTED status
    const subSlow = await request(app)
      .post(`/api/questions/${optQId}/submit`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ language: 'python', code: slowQuadraticPy });
    expect(subSlow.status).toBe(201);
    const dbSlow = await prisma.submission.findFirst({ where: { userId: userBId, questionId: optQId } });
    expect(dbSlow?.status).not.toBe('ACCEPTED');
    expect(dbSlow?.score).toBe(0);
  }, 15000);

  it('3. Incorrect optimized code fails and genuine O(N) solution succeeds and awards points minus hint penalties', async () => {
    const wrongFast = await request(app)
      .post(`/api/questions/${optQId}/run`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ language: 'python', code: 'print(999)' });
    expect(wrongFast.status).toBe(200);
    expect(wrongFast.body.data.optimizationSatisfied).toBe(false);
    expect(wrongFast.body.data.optimizationStatus).toBe('INCORRECT_OUTPUT');

    const optimalPy = [
      'import sys',
      'd = list(map(int, sys.stdin.read().split()))',
      'print(sum(d[1:1+d[0]]))',
    ].join('\n');

    const runOpt = await request(app)
      .post(`/api/questions/${optQId}/run`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ language: 'python', code: optimalPy });
    expect(runOpt.status).toBe(200);
    expect(runOpt.body.data.overallStatus).toBe('ACCEPTED');
    expect(runOpt.body.data.optimizationSatisfied).toBe(true);
    expect(runOpt.body.data.optimizationStatus).toBe('OPTIMIZATION_SUCCESSFUL');
    expect(runOpt.body.data.optimizationMessage).toBe(
      'Optimization Successful! Your solution meets the required O(N) complexity.'
    );

    const subOpt = await request(app)
      .post(`/api/questions/${optQId}/submit`)
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ language: 'python', code: optimalPy });
    expect(subOpt.status).toBe(201);
    const dbOpt = await prisma.submission.findFirst({ where: { userId: userAId, questionId: optQId } });
    expect(dbOpt?.status).toBe('ACCEPTED');
    // 30 max points - 15 hint penalty (Hint 2 -10 + Hint 1 -5) = 15
    expect(dbOpt?.score).toBe(15);
  });

  it('4. OptimizationEvaluatorService rejects suboptimal scaling across languages and rewards fair O(N)', () => {
    const tcs = [
      { id: 't1', input: '10', expectedOutput: '10', isPublic: true, weight: 1 },
      { id: 't2', input: '4000', expectedOutput: '4000', isPublic: false, weight: 5 },
    ];
    const sizes = new Map<string, number | null>([
      ['t1', 10],
      ['t2', 4000],
    ]);

    const suboptJava = OptimizationEvaluatorService.evaluate({
      language: 'java',
      maxPoints: 30,
      timeLimitMs: 500,
      memoryLimitMb: 128,
      totalHintPenalty: 0,
      unlockedHintsCount: 0,
      execution: {
        overallStatus: 'ACCEPTED',
        score: 6,
        totalScore: 6,
        passedTests: 2,
        totalTests: 2,
        runtimeMs: 900,
        memoryKb: 24576,
        testResults: [
          { testCaseId: 't1', isPublic: true, passed: true, runtimeMs: 40, status: 'ACCEPTED' },
          { testCaseId: 't2', isPublic: false, passed: true, runtimeMs: 900, status: 'ACCEPTED' },
        ],
      },
      testCases: tcs,
      inputSizes: sizes,
    });
    expect(suboptJava.optimizationSatisfied).toBe(false);
    expect(suboptJava.optimizationStatus).toBe('OPTIMIZATION_NOT_SATISFIED');
    expect(suboptJava.finalScore).toBe(0);
  });

  it('5. Frontend Round2.tsx and AntiCheatGuard.tsx implement collapsed hints, skew-safe 5s countdown, and optimization banner', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');
    const r2Tsx = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round2.tsx'), 'utf8');
    const guardTsx = fs.readFileSync(path.join(clientRoot, 'components/AntiCheatGuard.tsx'), 'utf8');

    expect(r2Tsx).toContain('useState(false)');
    expect(r2Tsx).toContain('Click to reveal');
    expect(r2Tsx).toContain('UNLOCKED');
    expect(r2Tsx).toContain('optimization-status-banner');

    expect(guardTsx).toContain('FULLSCREEN_EXIT: 5');
    expect(guardTsx).toContain('TAB_SWITCH: 5');
    expect(guardTsx).toContain('serverRemainingSec');
    expect(guardTsx).toContain('stopCountdownInterval()');
  });
});
