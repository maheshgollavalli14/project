import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import {
  Role,
  ContestStatus,
  RoundStatus,
  RoundType,
  QuestionType,
  Difficulty,
} from '@prisma/client';
import { secureShuffle, reconcileQuestionOrder, orderQuestionsByIds } from '../src/utils/questionOrder.js';

describe('CODEBREAK Per-User Random Question Ordering Suite', () => {
  const PARTICIPANT_COUNT = 10;
  const participantEmails = Array.from({ length: PARTICIPANT_COUNT }, (_, i) =>
    `rand_order_p${String(i + 1).padStart(2, '0')}@codebreak.dev`
  );
  const nonQualifiedEmail = 'rand_order_unqualified@codebreak.dev';
  const adminEmail = 'rand_order_admin@codebreak.dev';

  let contestId: string;
  let round1Id: string;
  let round2Id: string;
  let round3Id: string;

  let canonicalR1Ids: string[] = [];
  let canonicalR2Ids: string[] = [];
  let canonicalR3Ids: string[] = [];

  const participants: { id: string; email: string; token: string }[] = [];
  let nonQualifiedToken: string;
  let adminToken: string;

  const r1OrdersByUser = new Map<string, string[]>();
  const r2OrdersByUser = new Map<string, string[]>();
  const r3OrdersByUser = new Map<string, string[]>();

  beforeAll(async () => {
    const allEmails = [...participantEmails, nonQualifiedEmail, adminEmail];

    // Cleanup any leftover records from prior runs
    await prisma.violation.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: allEmails } } } });
    await prisma.user.deleteMany({ where: { email: { in: allEmails } } });
    await prisma.contest.deleteMany({ where: { title: 'CODEBREAK RANDOM ORDER TEST CONTEST' } });

    const passwordHash = await bcrypt.hash('Test@1234', 8);

    // Create Admin
    await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash,
        role: Role.ADMIN,
        profile: {
          create: {
            fullName: 'RandOrder Admin',
            college: 'CODEBREAK Committee',
            phone: '+91 9000000000',
            participantId: 'CB-RO-ADM',
          },
        },
      },
    });

    const adminLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: 'Test@1234' });
    expect(adminLogin.status).toBe(200);
    adminToken = adminLogin.body.data.token;

    // Create 10 synthetic participants
    for (let i = 0; i < PARTICIPANT_COUNT; i++) {
      const email = participantEmails[i];
      const user = await prisma.user.create({
        data: {
          email,
          passwordHash,
          role: Role.PARTICIPANT,
          profile: {
            create: {
              fullName: `Rand Participant ${i + 1}`,
              college: 'Test Institute',
              phone: `+91 91000000${String(i).padStart(2, '0')}`,
              participantId: `CB-RO-P${String(i + 1).padStart(2, '0')}`,
            },
          },
        },
      });

      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email, password: 'Test@1234' });
      expect(loginRes.status).toBe(200);
      participants.push({ id: user.id, email, token: loginRes.body.data.token });
    }

    // Create 1 non-qualified participant for Round 3 gating check
    await prisma.user.create({
      data: {
        email: nonQualifiedEmail,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Unqualified Participant',
            college: 'Test Institute',
            phone: '+91 9200000099',
            participantId: 'CB-RO-UNQ',
          },
        },
      },
    });
    const unqLogin = await request(app)
      .post('/api/auth/login')
      .send({ email: nonQualifiedEmail, password: 'Test@1234' });
    expect(unqLogin.status).toBe(200);
    nonQualifiedToken = unqLogin.body.data.token;

    // Create isolated Contest with 3 Active Rounds (overlapping check bypassed via direct creation for independent round testing)
    const now = new Date();
    const end = new Date(now.getTime() + 60 * 60 * 1000);

    const contest = await prisma.contest.create({
      data: {
        title: 'CODEBREAK RANDOM ORDER TEST CONTEST',
        tagline: 'TEST',
        description: 'Isolated test contest for per-user random question ordering',
        status: ContestStatus.ACTIVE,
        qualificationCutoff: 10,
      },
    });
    contestId = contest.id;

    const r1 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 1,
        title: 'Test Round 1',
        description: 'R1',
        type: RoundType.MCQ_OUTPUT_CODING,
        status: RoundStatus.ACTIVE,
        startTime: now,
        endTime: end,
      },
    });
    round1Id = r1.id;

    const r2 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 2,
        title: 'Test Round 2',
        description: 'R2',
        type: RoundType.DEBUGGING_JUMBLED,
        status: RoundStatus.ACTIVE,
        startTime: now,
        endTime: end,
      },
    });
    round2Id = r2.id;

    const r3 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 3,
        title: 'Test Round 3',
        description: 'R3',
        type: RoundType.FINAL_CODING,
        status: RoundStatus.ACTIVE,
        startTime: now,
        endTime: end,
      },
    });
    round3Id = r3.id;

    // Seed 6 MCQs in Round 1
    for (let i = 1; i <= 6; i++) {
      const q = await prisma.question.create({
        data: {
          roundId: round1Id,
          orderNumber: i,
          title: `R1 Bank Question ${i}`,
          description: `Determine answer for bank question #${i}`,
          type: QuestionType.MCQ,
          difficulty: Difficulty.EASY,
          points: 10 + i, // Distinct points per question to verify evaluation mapping
          options: {
            create: [
              { text: `Correct Choice Q${i}`, isCorrect: true, orderNumber: 1 },
              { text: `Wrong Choice Q${i}`, isCorrect: false, orderNumber: 2 },
            ],
          },
        },
      });
      canonicalR1Ids.push(q.id);
    }

    // Seed 5 Debugging questions in Round 2 (with hidden test cases)
    for (let i = 1; i <= 5; i++) {
      const q = await prisma.question.create({
        data: {
          roundId: round2Id,
          orderNumber: i,
          title: `R2 Debug Question ${i}`,
          description: `Fix bug #${i}`,
          type: QuestionType.DEBUGGING,
          difficulty: Difficulty.MEDIUM,
          points: 20,
          initialCode: `print("buggy_${i}")`,
          expectedOutput: `fixed_${i}`,
          testCases: {
            create: [
              { input: '', expectedOutput: `fixed_${i}`, isPublic: true, weight: 1 },
              { input: '', expectedOutput: `hidden_${i}`, isPublic: false, weight: 1 },
            ],
          },
        },
      });
      canonicalR2Ids.push(q.id);
    }

    // Seed 4 Coding questions in Round 3 (with hidden test cases)
    for (let i = 1; i <= 4; i++) {
      const q = await prisma.question.create({
        data: {
          roundId: round3Id,
          orderNumber: i,
          title: `R3 Coding Question ${i}`,
          description: `Solve problem #${i}`,
          type: QuestionType.CODING,
          difficulty: Difficulty.HARD,
          points: 50,
          initialCode: `def solve():\n    pass`,
          expectedOutput: `ans_${i}`,
          testCases: {
            create: [
              { input: '', expectedOutput: `ans_${i}`, isPublic: true, weight: 1 },
              { input: '', expectedOutput: `secret_${i}`, isPublic: false, weight: 1 },
            ],
          },
        },
      });
      canonicalR3Ids.push(q.id);
    }

    // Qualify the 10 test participants for Round 3 (keep nonQualifiedEmail unqualified)
    for (let i = 0; i < PARTICIPANT_COUNT; i++) {
      await prisma.score.create({
        data: {
          contestId,
          roundId: round2Id,
          userId: participants[i].id,
          points: 100,
          solvedCount: 5,
          isQualified: true,
        },
      });
    }
  });

  afterAll(async () => {
    const allEmails = [...participantEmails, nonQualifiedEmail, adminEmail];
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

  it('0. Unit checks: secureShuffle, reconcileQuestionOrder, and orderQuestionsByIds preserve integrity', () => {
    const source = ['q1', 'q2', 'q3', 'q4', 'q5'];
    const shuffled = secureShuffle(source);
    expect(source).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']); // immutable input
    expect(shuffled.sort()).toEqual(['q1', 'q2', 'q3', 'q4', 'q5']);

    // Existing saved order preserved; newly added q6 shuffled & appended; removed q2 dropped
    const rec = reconcileQuestionOrder(['q4', 'q2', 'q1', 'q5', 'q3'], ['q1', 'q3', 'q4', 'q5', 'q6']);
    expect(rec.changed).toBe(true);
    expect(rec.orderedIds.slice(0, 4)).toEqual(['q4', 'q1', 'q5', 'q3']);
    expect(rec.orderedIds[4]).toBe('q6');

    const unchanged = reconcileQuestionOrder(['q3', 'q1', 'q2'], ['q1', 'q2', 'q3']);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.orderedIds).toEqual(['q3', 'q1', 'q2']);

    const mapped = orderQuestionsByIds(
      [
        { id: 'q1', orderNumber: 1 },
        { id: 'q2', orderNumber: 2 },
        { id: 'q3', orderNumber: 3 },
      ],
      ['q3', 'q1', 'q2']
    );
    expect(mapped.map((q) => ({ id: q.id, orderNumber: q.orderNumber }))).toEqual([
      { id: 'q3', orderNumber: 1 },
      { id: 'q1', orderNumber: 2 },
      { id: 'q2', orderNumber: 3 },
    ]);
  });

  it('1. 10 synthetic participants receive distinct randomized Round 1 orders from the same pool', async () => {
    const distinctSerializedOrders = new Set<string>();
    const positionMapByQuestion = new Map<string, Set<number>>();
    for (const qId of canonicalR1Ids) {
      positionMapByQuestion.set(qId, new Set<number>());
    }

    for (const p of participants) {
      const res = await request(app)
        .get(`/api/rounds/${round1Id}`)
        .set('Authorization', `Bearer ${p.token}`);

      expect(res.status).toBe(200);
      const questions = res.body.data.round.questions;
      expect(questions).toHaveLength(canonicalR1Ids.length);

      // Verify sequential 1-based display numbering
      expect(questions.map((q: any) => q.orderNumber)).toEqual([1, 2, 3, 4, 5, 6]);

      // Verify same question pool
      const ids: string[] = questions.map((q: any) => q.id);
      expect([...ids].sort()).toEqual([...canonicalR1Ids].sort());

      // Security check: no hidden option correctness leaked
      for (const q of questions) {
        for (const opt of q.options) {
          expect(opt.isCorrect).toBeUndefined();
          expect(opt.explanation).toBeUndefined();
        }
      }

      r1OrdersByUser.set(p.id, ids);
      distinctSerializedOrders.add(ids.join(','));
      ids.forEach((id, idx) => positionMapByQuestion.get(id)?.add(idx + 1));
    }

    // With 10 participants and 6! = 720 permutations, participants must see multiple distinct orders
    expect(distinctSerializedOrders.size).toBeGreaterThanOrEqual(5);

    // Every question should appear at multiple distinct positions across the 10 participants
    for (const positions of positionMapByQuestion.values()) {
      expect(positions.size).toBeGreaterThan(1);
    }
  });

  it('2. Order persists in DB and stays identical on refresh and logout/re-login', async () => {
    const target = participants[0];
    const expectedOrder = r1OrdersByUser.get(target.id)!;

    // Verify DB persistence
    const progress = await prisma.participantRoundProgress.findUnique({
      where: { userId_roundId: { userId: target.id, roundId: round1Id } },
    });
    expect(progress).not.toBeNull();
    expect(progress!.questionOrder).toEqual(expectedOrder);

    // Refresh simulation (3 consecutive GET requests)
    for (let i = 0; i < 3; i++) {
      const refreshRes = await request(app)
        .get(`/api/rounds/${round1Id}`)
        .set('Authorization', `Bearer ${target.token}`);
      expect(refreshRes.status).toBe(200);
      expect(refreshRes.body.data.round.questions.map((q: any) => q.id)).toEqual(expectedOrder);
    }

    // Logout and re-login
    await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${target.token}`);

    const reloginRes = await request(app)
      .post('/api/auth/login')
      .send({ email: target.email, password: 'Test@1234' });
    expect(reloginRes.status).toBe(200);
    target.token = reloginRes.body.data.token;

    const afterReloginRes = await request(app)
      .get(`/api/rounds/${round1Id}`)
      .set('Authorization', `Bearer ${target.token}`);
    expect(afterReloginRes.status).toBe(200);
    expect(afterReloginRes.body.data.round.questions.map((q: any) => q.id)).toEqual(expectedOrder);
  });

  it('3. Autosaved answers and submissions attach to original DB question IDs and evaluate accurately', async () => {
    const p1 = participants[0];
    const p2 = participants[1];

    const p1Res = await request(app)
      .get(`/api/rounds/${round1Id}`)
      .set('Authorization', `Bearer ${p1.token}`);
    const p2Res = await request(app)
      .get(`/api/rounds/${round1Id}`)
      .set('Authorization', `Bearer ${p2.token}`);

    // Participant 1's displayed Q1 (index 0) and Participant 2's displayed Q2 (index 1)
    const p1DisplayQ1 = p1Res.body.data.round.questions[0];
    const p2DisplayQ2 = p2Res.body.data.round.questions[1];

    // Fetch DB options for exact correctness verification
    const p1DbQuestion = await prisma.question.findUnique({
      where: { id: p1DisplayQ1.id },
      include: { options: true },
    });
    const p2DbQuestion = await prisma.question.findUnique({
      where: { id: p2DisplayQ2.id },
      include: { options: true },
    });

    const p1CorrectOpt = p1DbQuestion!.options.find((o) => o.isCorrect)!;
    const p2WrongOpt = p2DbQuestion!.options.find((o) => !o.isCorrect)!;

    // Save draft on displayed Q1 for P1 -> verify restored at index 0 with exact questionId
    const saveRes = await request(app)
      .post(`/api/questions/${p1DisplayQ1.id}/save`)
      .set('Authorization', `Bearer ${p1.token}`)
      .send({ selectedOptionId: p1CorrectOpt.id, markedForReview: true });
    expect(saveRes.status).toBe(200);

    const reloadP1 = await request(app)
      .get(`/api/rounds/${round1Id}`)
      .set('Authorization', `Bearer ${p1.token}`);
    expect(reloadP1.body.data.round.questions[0].id).toBe(p1DisplayQ1.id);
    expect(reloadP1.body.data.round.questions[0].savedState.selectedOptionId).toBe(p1CorrectOpt.id);
    expect(reloadP1.body.data.round.questions[0].savedState.markedForReview).toBe(true);

    // Submit P1 correct answer and P2 wrong answer
    const sub1 = await request(app)
      .post(`/api/questions/${p1DisplayQ1.id}/submit`)
      .set('Authorization', `Bearer ${p1.token}`)
      .send({ selectedOptionId: p1CorrectOpt.id });
    expect(sub1.status).toBe(201);

    const sub2 = await request(app)
      .post(`/api/questions/${p2DisplayQ2.id}/submit`)
      .set('Authorization', `Bearer ${p2.token}`)
      .send({ selectedOptionId: p2WrongOpt.id });
    expect(sub2.status).toBe(201);

    // Verify DB Submission & Score evaluation tied strictly to original question IDs
    const dbSub1 = await prisma.submission.findFirst({
      where: { userId: p1.id, questionId: p1DisplayQ1.id },
    });
    expect(dbSub1).not.toBeNull();
    expect(dbSub1!.status).toBe('ACCEPTED');
    expect(dbSub1!.score).toBe(p1DbQuestion!.points);

    const dbSub2 = await prisma.submission.findFirst({
      where: { userId: p2.id, questionId: p2DisplayQ2.id },
    });
    expect(dbSub2).not.toBeNull();
    expect(dbSub2!.status).toBe('WRONG_ANSWER');
    expect(dbSub2!.score).toBe(0);
  });

  it('4. Security: participant cannot view another user order or tamper with assigned order', async () => {
    const p1 = participants[0];
    const p2 = participants[1];
    const p1Order = r1OrdersByUser.get(p1.id)!;

    // Attempting to pass ?userId=<p2Id> returns only p1's own order
    const spoofedRes = await request(app)
      .get(`/api/rounds/${round1Id}?userId=${p2.id}`)
      .set('Authorization', `Bearer ${p1.token}`);
    expect(spoofedRes.status).toBe(200);
    expect(spoofedRes.body.data.round.questions.map((q: any) => q.id)).toEqual(p1Order);

    // Attempting to send questionOrder in save payload does not alter DB order
    const reversedOrder = [...p1Order].reverse();
    await request(app)
      .post(`/api/questions/${p1Order[0]}/save`)
      .set('Authorization', `Bearer ${p1.token}`)
      .send({ selectedOptionId: null, questionOrder: reversedOrder });

    const dbProgress = await prisma.participantRoundProgress.findUnique({
      where: { userId_roundId: { userId: p1.id, roundId: round1Id } },
    });
    expect(dbProgress!.questionOrder).toEqual(p1Order);
  });

  it('5. Round 2 & Round 3 maintain independent per-user randomized orders & preserve qualification gating', async () => {
    // Round 2 across 10 participants
    const distinctR2 = new Set<string>();
    for (const p of participants) {
      const res = await request(app)
        .get(`/api/rounds/${round2Id}`)
        .set('Authorization', `Bearer ${p.token}`);
      expect(res.status).toBe(200);

      const questions = res.body.data.round.questions;
      expect(questions).toHaveLength(canonicalR2Ids.length);
      expect(questions.map((q: any) => q.orderNumber)).toEqual([1, 2, 3, 4, 5]);
      // Security: hidden test cases & expectedOutput stripped for Round 2
      for (const q of questions) {
        expect(q.expectedOutput).toBeUndefined();
        expect(q.testCases.every((tc: any) => tc.isPublic === true)).toBe(true);
      }

      const ids: string[] = questions.map((q: any) => q.id);
      expect([...ids].sort()).toEqual([...canonicalR2Ids].sort());
      r2OrdersByUser.set(p.id, ids);
      distinctR2.add(ids.join(','));
    }
    expect(distinctR2.size).toBeGreaterThanOrEqual(4);

    // Non-qualified participant still blocked from Round 3
    const blockedRes = await request(app)
      .get(`/api/rounds/${round3Id}`)
      .set('Authorization', `Bearer ${nonQualifiedToken}`);
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.body.code).toBe('NOT_QUALIFIED');

    // Round 3 across 10 qualified participants
    const distinctR3 = new Set<string>();
    for (const p of participants) {
      const res = await request(app)
        .get(`/api/rounds/${round3Id}`)
        .set('Authorization', `Bearer ${p.token}`);
      expect(res.status).toBe(200);

      const questions = res.body.data.round.questions;
      expect(questions).toHaveLength(canonicalR3Ids.length);
      expect(questions.map((q: any) => q.orderNumber)).toEqual([1, 2, 3, 4]);
      for (const q of questions) {
        expect(q.expectedOutput).toBeUndefined();
        expect(q.testCases.every((tc: any) => tc.isPublic === true)).toBe(true);
      }

      const ids: string[] = questions.map((q: any) => q.id);
      expect([...ids].sort()).toEqual([...canonicalR3Ids].sort());
      r3OrdersByUser.set(p.id, ids);
      distinctR3.add(ids.join(','));
    }
    expect(distinctR3.size).toBeGreaterThanOrEqual(3);

    // Verify Participant 1 has 3 independent ParticipantRoundProgress rows matching their 3 orders
    const p1Progresses = await prisma.participantRoundProgress.findMany({
      where: { userId: participants[0].id },
    });
    expect(p1Progresses).toHaveLength(3);
    const byRound = new Map(p1Progresses.map((pr) => [pr.roundId, pr.questionOrder]));
    expect(byRound.get(round1Id)).toEqual(r1OrdersByUser.get(participants[0].id));
    expect(byRound.get(round2Id)).toEqual(r2OrdersByUser.get(participants[0].id));
    expect(byRound.get(round3Id)).toEqual(r3OrdersByUser.get(participants[0].id));
  });

  it('6. Admin continues to view original canonical question bank order unaffected', async () => {
    const adminRound1 = await request(app)
      .get(`/api/rounds/${round1Id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminRound1.status).toBe(200);
    expect(adminRound1.body.data.round.questions.map((q: any) => q.id)).toEqual(canonicalR1Ids);
    expect(adminRound1.body.data.round.questions.map((q: any) => q.orderNumber)).toEqual([1, 2, 3, 4, 5, 6]);

    const adminBank = await request(app)
      .get(`/api/admin/questions?roundId=${round1Id}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(adminBank.status).toBe(200);
    expect(adminBank.body.data.questions.map((q: any) => q.id)).toEqual(canonicalR1Ids);
    expect(adminBank.body.data.questions.map((q: any) => q.orderNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
