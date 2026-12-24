import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import { Role, ContestStatus, RoundStatus, RoundType, QuestionType, Difficulty } from '@prisma/client';

describe('CODEBREAK LeetCode-Style Expected Output & Multiline Result Formatting Suite', () => {
  const email = 'output_fmt_participant@codebreak.dev';
  const contestTitle = 'CODEBREAK OUTPUT FORMAT TEST CONTEST';

  let token = '';
  let contestId = '';
  let questionId = '';

  beforeAll(async () => {
    await prisma.submission.deleteMany({ where: { user: { email } } });
    await prisma.userSession.deleteMany({ where: { user: { email } } });
    await prisma.user.deleteMany({ where: { email } });
    await prisma.contest.deleteMany({ where: { title: contestTitle } });

    const hash = await bcrypt.hash('Test@1234', 6);
    await prisma.user.create({
      data: {
        email,
        passwordHash: hash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Output Format Tester',
            college: 'Test Lab',
            phone: '9000007777',
            participantId: 'CB-OFMT-1',
          },
        },
      },
    });

    const loginRes = await request(app).post('/api/auth/login').send({ email, password: 'Test@1234' });
    expect(loginRes.status).toBe(200);
    token = loginRes.body.data.token;

    const now = Date.now();
    const contest = await prisma.contest.create({
      data: {
        title: contestTitle,
        description: 'Multiline output formatting test',
        status: ContestStatus.ACTIVE,
        rounds: {
          create: {
            roundNumber: 2,
            title: 'R2 Output Format',
            description: 'R2',
            type: RoundType.OPTIMIZATION,
            status: RoundStatus.ACTIVE,
            startTime: new Date(now - 60_000),
            endTime: new Date(now + 3600_000),
            durationMinutes: 45,
            questions: {
              create: {
                orderNumber: 1,
                title: 'Two Line Output',
                description: 'Print 5 then 4 on separate lines',
                type: QuestionType.OPTIMIZATION,
                difficulty: Difficulty.EASY,
                points: 10,
                timeLimitMs: 3000,
                memoryLimitMb: 128,
                allowedLanguages: 'python,c,cpp,java',
                testCases: {
                  create: [
                    { input: '5 4', expectedOutput: '5\n4', isPublic: true, weight: 5 },
                    { input: 'SECRET_99 SECRET_88', expectedOutput: 'SECRET_99\nSECRET_88', isPublic: false, weight: 5 },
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
    questionId = contest.rounds[0].questions[0].id;
  });

  afterAll(async () => {
    await prisma.submission.deleteMany({ where: { user: { email } } });
    await prisma.userSession.deleteMany({ where: { user: { email } } });
    await prisma.user.deleteMany({ where: { email } });
    if (contestId) await prisma.contest.deleteMany({ where: { id: contestId } });
  });

  it('1. Preserves single-line and multiline outputs, blank lines, and leading/trailing spaces in IsolatedRunner', async () => {
    // Single-line output
    const single = await IsolatedRunner.executeCode(
      'python',
      'print("42")',
      [{ id: 's1', input: '', expectedOutput: '42', isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(single.overallStatus).toBe('ACCEPTED');
    expect(single.testResults[0].expectedOutput).toBe('42');
    expect(single.testResults[0].actualOutput).toBe('42');

    // Multiline output (5\n4 must NOT become "5 4")
    const multi = await IsolatedRunner.executeCode(
      'python',
      'print(5)\nprint(4)',
      [{ id: 'm1', input: '', expectedOutput: '5\n4', isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(multi.overallStatus).toBe('ACCEPTED');
    expect(multi.testResults[0].expectedOutput).toBe('5\n4');
    expect(multi.testResults[0].actualOutput).toBe('5\n4');

    // Wrong answer: multiline expected vs single-line actual
    const wrong = await IsolatedRunner.executeCode(
      'python',
      'print("5 4")',
      [{ id: 'w1', input: '', expectedOutput: '5\n4', isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(wrong.overallStatus).toBe('WRONG_ANSWER');
    expect(wrong.testResults[0].expectedOutput).toBe('5\n4');
    expect(wrong.testResults[0].actualOutput).toBe('5 4');

    // Blank lines preserved
    const blankLines = await IsolatedRunner.executeCode(
      'python',
      'print("5")\nprint("")\nprint("4")',
      [{ id: 'b1', input: '', expectedOutput: '5\n\n4', isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(blankLines.overallStatus).toBe('ACCEPTED');
    expect(blankLines.testResults[0].actualOutput).toBe('5\n\n4');

    // Leading & trailing spaces preserved in display while judging rules pass
    const spaces = await IsolatedRunner.executeCode(
      'python',
      'print("  5  ")\nprint("  4  ")',
      [{ id: 'sp1', input: '', expectedOutput: '5\n4', isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(spaces.overallStatus).toBe('ACCEPTED');
    expect(spaces.testResults[0].actualOutput).toBe('  5  \n  4  ');
    expect(spaces.testResults[0].expectedOutput).toBe('5\n4');
  });

  it('2. Preserves multiline output across Python, C, C++, and Java and handles errors + large output', async () => {
    const tc = [{ id: 'lang-m', input: '', expectedOutput: '5\n4', isPublic: true, weight: 1 }];

    const [py, c, cpp, java] = await Promise.all([
      IsolatedRunner.executeCode('python', 'print("5\\n4")', tc, 3000, 128),
      IsolatedRunner.executeCode('c', '#include <stdio.h>\nint main(){ printf("5\\n4\\n"); return 0; }', tc, 3000, 128),
      IsolatedRunner.executeCode('cpp', '#include <iostream>\nint main(){ std::cout << "5\\n4\\n"; return 0; }', tc, 3000, 128),
      IsolatedRunner.executeCode('java', 'public class Main { public static void main(String[] a){ System.out.println(5); System.out.println(4); } }', tc, 3000, 128),
    ]);

    for (const res of [py, c, cpp, java]) {
      expect(res.overallStatus).toBe('ACCEPTED');
      expect(res.testResults[0].actualOutput).toBe('5\n4');
      expect(res.testResults[0].expectedOutput).toBe('5\n4');
    }

    // Compilation error
    const ce = await IsolatedRunner.executeCode('cpp', 'int main(){ bad_syntax }', tc, 3000, 128);
    expect(ce.overallStatus).toBe('COMPILATION_ERROR');
    expect(ce.compilerError).toBeTruthy();

    // Runtime error
    const re = await IsolatedRunner.executeCode('python', 'raise ValueError("boom")', tc, 3000, 128);
    expect(re.overallStatus).toBe('RUNTIME_ERROR');
    expect(re.testResults[0].errorMessage).toContain('ValueError');

    // Large multiline output (400 lines)
    const expectedLarge = Array.from({ length: 400 }, (_, i) => `line_${i}`).join('\n');
    const large = await IsolatedRunner.executeCode(
      'python',
      'for i in range(400): print(f"line_{i}")',
      [{ id: 'lg1', input: '', expectedOutput: expectedLarge, isPublic: true, weight: 1 }],
      3000,
      128
    );
    expect(large.overallStatus).toBe('ACCEPTED');
    expect(large.testResults[0].actualOutput).toBe(expectedLarge);
  }, 45000);

  it('3. /api/questions/:id/run returns Expected Output and Result from Your Code for public cases without leaking hidden tests', async () => {
    const runRes = await request(app)
      .post(`/api/questions/${questionId}/run`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        language: 'python',
        code: 'a, b = input().split()\nprint(a)\nprint(b)\n',
      });

    expect(runRes.status).toBe(200);
    expect(runRes.body.data.overallStatus).toBe('ACCEPTED');
    expect(runRes.body.data.testResults).toHaveLength(1);
    expect(runRes.body.data.testResults[0].expectedOutput).toBe('5\n4');
    expect(runRes.body.data.testResults[0].actualOutput).toBe('5\n4');
    expect(JSON.stringify(runRes.body)).not.toContain('SECRET_99');
    expect(JSON.stringify(runRes.body)).not.toContain('SECRET_88');
  });

  it('4. Frontend TestResultsPanel & Round1/2/3 render Expected Output and Result from Your Code with whitespace-pre-wrap and no custom input', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');
    const panelTsx = fs.readFileSync(path.join(clientRoot, 'components/TestResultsPanel.tsx'), 'utf8');
    const r1Tsx = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round1.tsx'), 'utf8');
    const r2Tsx = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round2.tsx'), 'utf8');
    const r3Tsx = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round3.tsx'), 'utf8');

    expect(panelTsx).toContain('Expected Output');
    expect(panelTsx).toContain('Result from Your Code');
    expect(panelTsx).not.toContain('Actual Output');
    expect(panelTsx).toContain('whitespace-pre-wrap');
    expect(panelTsx).toContain('overflow-auto');
    expect(panelTsx).not.toMatch(/Custom Input/i);

    expect(r1Tsx).toContain('<TestResultsPanel');
    expect(r2Tsx).toContain('<TestResultsPanel');
    expect(r3Tsx).toContain('<TestResultsPanel');
  });
});
