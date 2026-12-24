import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';

describe('Round Templates Seeding & Final Submit Integration Suite', () => {
  let adminToken: string;
  let participantToken: string;
  let round1Id: string;
  let round2Id: string;
  let round3Id: string;
  let optQuestionId: string;

  beforeAll(async () => {
    // Clear sessions for test users
    await prisma.userSession.deleteMany({
      where: { user: { email: { in: ['admin@codebreak.dev', 'alex.chen@mit.edu'] } } },
    });
    await prisma.participantRoundProgress.deleteMany({
      where: { user: { email: 'alex.chen@mit.edu' } },
    });
    await prisma.auditLog.deleteMany({
      where: { actorEmail: 'alex.chen@mit.edu' },
    });

    // 1. Authenticate Admin
    const adminRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'admin@codebreak.dev', password: 'Admin@CodeBreak2026' });
    expect(adminRes.status).toBe(200);
    adminToken = adminRes.body.data.token;

    // 2. Authenticate Solo Participant
    const partRes = await request(app)
      .post('/api/auth/login')
      .send({ email: 'alex.chen@mit.edu', password: 'Password@123' });
    expect(partRes.status).toBe(200);
    participantToken = partRes.body.data.token;

    // Get rounds
    const contest = await prisma.contest.findFirst({
      include: { rounds: true },
    });
    expect(contest).toBeDefined();

    const r1 = contest!.rounds.find((r) => r.roundNumber === 1);
    const r2 = contest!.rounds.find((r) => r.roundNumber === 2);
    const r3 = contest!.rounds.find((r) => r.roundNumber === 3);

    round1Id = r1!.id;
    round2Id = r2!.id;
    round3Id = r3!.id;

    // Make Round 2 active for optimization submission test
    await prisma.contestRound.update({
      where: { id: round2Id },
      data: {
        status: 'ACTIVE',
        startTime: new Date(Date.now() - 5 * 60 * 1000),
        endTime: new Date(Date.now() + 60 * 60 * 1000),
      },
    });
  });

  it('1. Admin seeds Round 1 Template Pack (4 Jumbled & Buggy Problems)', async () => {
    const res = await request(app)
      .post('/api/admin/questions/seed-template')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ roundNumber: 1, clearExisting: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.createdCount).toBe(4);

    const questions = await prisma.question.findMany({
      where: { roundId: round1Id },
      include: { testCases: true },
    });
    expect(questions.length).toBe(4);
    for (const q of questions) {
      expect(['JUMBLED', 'DEBUGGING']).toContain(q.type);
      expect(q.testCases.length).toBeGreaterThanOrEqual(2);
      expect(q.initialCode).toBeTruthy();
    }
  });

  it('2. Admin seeds Round 2 Template Pack (3 Multi-Language Optimization Problems)', async () => {
    const res = await request(app)
      .post('/api/admin/questions/seed-template')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ roundNumber: 2, clearExisting: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.createdCount).toBe(3);

    // Verify in DB
    const questions = await prisma.question.findMany({
      where: { roundId: round2Id },
      include: { testCases: true },
      orderBy: { orderNumber: 'asc' },
    });
    expect(questions.length).toBe(3);
    optQuestionId = questions[0].id;
    expect(questions[0].allowedLanguages).toBe('python,c,cpp,java');

    for (const q of questions) {
      expect(q.type).toBe('OPTIMIZATION');
      expect(q.allowedLanguages.length).toBeGreaterThan(0);
      expect(q.testCases.length).toBeGreaterThanOrEqual(3);
      expect(q.starterCodes).toBeTruthy();
      expect(q.hints).toBeTruthy();
    }
  });

  it('3. Admin seeds Round 3 Template Pack (3 Grand Finale Algorithmic Scenarios)', async () => {
    const res = await request(app)
      .post('/api/admin/questions/seed-template')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ roundNumber: 3, clearExisting: true });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.createdCount).toBe(3);

    const questions = await prisma.question.findMany({
      where: { roundId: round3Id },
      include: { testCases: true },
    });
    expect(questions.length).toBe(3);
    for (const q of questions) {
      expect(q.type).toBe('CODING');
      expect(q.testCases.length).toBeGreaterThanOrEqual(3);
      expect(q.description).toContain('### Problem Scenario');
    }
  });

  it('4. Participant submits valid optimized Python solution to Round 2 problem -> ACCEPTED in DB, SUBMITTED to participant', async () => {
    const optimalPython = `import sys
from collections import Counter

def count_pairs(nums, target):
    seen = Counter()
    ans = 0
    for x in nums:
        ans += seen[target - x]
        seen[x] += 1
    return ans

def solve():
    data = sys.stdin.read().split()
    if not data:
        return
    n = int(data[0])
    target = int(data[1])
    nums = [int(x) for x in data[2:2+n]]
    print(count_pairs(nums, target))

if __name__ == '__main__':
    solve()
`;
    const res = await request(app)
      .post(`/api/questions/${optQuestionId}/submit`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ code: optimalPython, language: 'python' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('SUBMITTED');
    expect(res.body.data.isQuestionSubmitted).toBe(true);

    // Authoritative internal evaluation in DB
    const sub = await prisma.submission.findFirst({
      where: { id: res.body.data.submissionId },
    });
    expect(sub?.status).toBe('ACCEPTED');
    expect(sub?.score).toBeGreaterThan(0);
  });

  it('5. Duplicate submission on locked Round 2 optimization question is rejected with 409', async () => {
    const res = await request(app)
      .post(`/api/questions/${optQuestionId}/submit`)
      .set('Authorization', `Bearer ${participantToken}`)
      .send({ code: 'print(0)', language: 'python' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('QUESTION_ALREADY_SUBMITTED');
  });

  it('6. Participant clicks Final Submit -> Round finalized and locks released', async () => {
    const res = await request(app)
      .post(`/api/rounds/${round2Id}/finalize`)
      .set('Authorization', `Bearer ${participantToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toContain('submitted successfully');
  });
});
