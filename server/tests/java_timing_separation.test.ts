import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import os from 'os';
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
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';

describe('Round 2 Compilation vs Execution Timing Separation', () => {
  const testEmail = 'java_timing_r2_participant@codebreak.dev';
  let userId = '';
  let token = '';
  let contestId = '';
  let roundId = '';
  let questionId = '';

  const runnerBaseDir = path.join(os.tmpdir(), 'codebreak_runner');
  let baselineTempDirs = new Set<string>();

  const cleanup = async () => {
    if (contestId) {
      await prisma.contest.deleteMany({ where: { id: contestId } });
    }
    const existingUsers = await prisma.user.findMany({
      where: { email: testEmail },
      select: { id: true },
    });
    const ids = existingUsers.map((u) => u.id);
    if (userId && !ids.includes(userId)) ids.push(userId);
    if (ids.length > 0) {
      await prisma.userSession.deleteMany({ where: { userId: { in: ids } } });
      await prisma.profile.deleteMany({ where: { userId: { in: ids } } });
      await prisma.user.deleteMany({ where: { id: { in: ids } } });
    }
  };

  beforeAll(async () => {
    await cleanup();
    baselineTempDirs = new Set(
      fs.existsSync(runnerBaseDir)
        ? fs.readdirSync(runnerBaseDir).filter((f) => f.startsWith('run_'))
        : []
    );

    const passwordHash = await bcrypt.hash('TestPass123!', 4);
    const user = await prisma.user.create({
      data: {
        email: testEmail,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Java Timing Tester',
            college: 'Test Institute',
            phone: '9000000099',
            participantId: 'CB-JTIME-01',
          },
        },
      },
    });
    userId = user.id;

    const loginRes = await request(app).post('/api/auth/login').send({
      email: testEmail,
      password: 'TestPass123!',
    });
    expect(loginRes.status).toBe(200);
    token = loginRes.body.data.token;

    const now = Date.now();
    const contest = await prisma.contest.create({
      data: {
        title: `Java Timing Test Contest ${now}`,
        description: 'Synthetic test contest for compilation/execution timing verification',
        status: ContestStatus.ACTIVE,
        rounds: {
          create: {
            roundNumber: 2,
            title: 'Round 2 Timing Test',
            description: 'Synthetic Round 2',
            type: RoundType.DEBUGGING_JUMBLED,
            status: RoundStatus.ACTIVE,
            durationMinutes: 60,
            startTime: new Date(now - 60_000),
            endTime: new Date(now + 3600_000),
            questions: {
              create: {
                orderNumber: 1,
                title: 'Echo Greeting',
                description: 'Print Hello, <name>!',
                type: QuestionType.DEBUGGING,
                difficulty: Difficulty.EASY,
                points: 20,
                timeLimitMs: 3000,
                memoryLimitMb: 128,
                allowedLanguages: 'python,cpp,java,c',
                testCases: {
                  create: [
                    {
                      input: 'CODEBREAK',
                      expectedOutput: 'Hello, CODEBREAK!',
                      isPublic: true,
                      weight: 10,
                    },
                    {
                      input: 'SECRET_HIDDEN_INPUT_999',
                      expectedOutput: 'Hello, SECRET_HIDDEN_INPUT_999!',
                      isPublic: false,
                      weight: 10,
                    },
                  ],
                },
              },
            },
          },
        },
      },
      include: {
        rounds: {
          include: {
            questions: true,
          },
        },
      },
    });

    contestId = contest.id;
    roundId = contest.rounds[0].id;
    questionId = contest.rounds[0].questions[0].id;
  }, 30_000);

  afterAll(async () => {
    await cleanup();
    const stats = IsolatedRunner.getQueueStats();
    expect(stats.active).toBe(0);
    if (fs.existsSync(runnerBaseDir)) {
      const leaked = fs
        .readdirSync(runnerBaseDir)
        .filter((f) => f.startsWith('run_') && !baselineTempDirs.has(f));
      expect(leaked).toHaveLength(0);
    }
  });

  it('1. Java simple print output separates compilationTimeMs from runtimeMs', async () => {
    const code = `
public class Main {
  public static void main(String[] args) {
    System.out.println("Hello World");
  }
}`;
    const t0 = process.hrtime.bigint();
    const res = await IsolatedRunner.executeCode(
      'java',
      code,
      [{ id: 'j1', input: '', expectedOutput: 'Hello World', isPublic: true, weight: 10 }],
      3000,
      128
    );
    const totalWallMs = Number(process.hrtime.bigint() - t0) / 1_000_000;

    expect(res.overallStatus).toBe('ACCEPTED');
    expect(res.passedTests).toBe(1);
    expect(res.testResults[0].actualOutput).toBe('Hello World');
    expect(typeof res.compilationTimeMs).toBe('number');
    expect(res.compilationTimeMs!).toBeGreaterThan(0);
    expect(res.runtimeMs).toBeGreaterThanOrEqual(0);
    expect(res.runtimeMs).toBe(res.testResults[0].runtimeMs);
    // Compilation time must be excluded from execution runtimeMs (total wall >= compile + exec within 50ms clock rounding)
    expect(totalWallMs + 50).toBeGreaterThanOrEqual(res.compilationTimeMs! + res.runtimeMs);
    expect(res.runtimeMs).toBeLessThan(res.compilationTimeMs!);
    console.log('[TIMING] Java simple:', {
      compilationTimeMs: res.compilationTimeMs,
      runtimeMs: res.runtimeMs,
      totalWallMs: Math.round(totalWallMs),
    });
  }, 30_000);

  it('2. Java stdin reader preserves input/output handling with separate timing', async () => {
    const code = `
import java.util.Scanner;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    int a = sc.nextInt();
    int b = sc.nextInt();
    System.out.println(a + b);
  }
}`;
    const res = await IsolatedRunner.executeCode(
      'java',
      code,
      [
        { id: 'j2a', input: '19 23', expectedOutput: '42', isPublic: true, weight: 5 },
        { id: 'j2b', input: '100 250', expectedOutput: '350', isPublic: true, weight: 5 },
      ],
      3000,
      128
    );

    expect(res.overallStatus).toBe('ACCEPTED');
    expect(res.passedTests).toBe(2);
    expect(res.testResults[0].actualOutput).toBe('42');
    expect(res.testResults[1].actualOutput).toBe('350');
    expect(res.compilationTimeMs!).toBeGreaterThan(0);
    expect(res.runtimeMs).toBe(Math.max(res.testResults[0].runtimeMs, res.testResults[1].runtimeMs));
    console.log('[TIMING] Java stdin:', {
      compilationTimeMs: res.compilationTimeMs,
      runtimeMs: res.runtimeMs,
      perTest: res.testResults.map((t) => t.runtimeMs),
    });
  }, 30_000);

  it('3. Java computationally intensive program measures compute runtime separately from compilation', async () => {
    const simpleRes = await IsolatedRunner.executeCode(
      'java',
      'public class Main { public static void main(String[] args) { System.out.println("ok"); } }',
      [{ id: 'j3s', input: '', expectedOutput: 'ok', isPublic: true, weight: 1 }],
      5000,
      128
    );

    // Real CPU-bound computation using dependent arithmetic steps (cannot be dead-code eliminated)
    const heavyCode = `
public class Main {
  public static void main(String[] args) {
    long acc = 1L;
    for (long i = 1; i <= 120_000_000L; i++) {
      acc = ((acc * 6364136223846793005L + i) ^ (acc >>> 17)) & 0x7fffffffL;
    }
    System.out.println(acc >= 0 ? "DONE" : "NEG");
  }
}`;
    const heavyT0 = process.hrtime.bigint();
    const heavyRes = await IsolatedRunner.executeCode(
      'java',
      heavyCode,
      [{ id: 'j3h', input: '', expectedOutput: 'DONE', isPublic: true, weight: 1 }],
      10_000,
      128
    );
    const heavyWallMs = Number(process.hrtime.bigint() - heavyT0) / 1_000_000;

    expect(simpleRes.overallStatus).toBe('ACCEPTED');
    expect(heavyRes.overallStatus).toBe('ACCEPTED');
    expect(heavyRes.compilationTimeMs!).toBeGreaterThan(0);
    expect(heavyRes.runtimeMs).toBeGreaterThan(simpleRes.runtimeMs);
    expect(heavyWallMs + 50).toBeGreaterThanOrEqual(heavyRes.compilationTimeMs! + heavyRes.runtimeMs);
    console.log('[TIMING] Java compute:', {
      simpleRuntimeMs: simpleRes.runtimeMs,
      heavyCompileMs: heavyRes.compilationTimeMs,
      heavyRuntimeMs: heavyRes.runtimeMs,
      heavyWallMs: Math.round(heavyWallMs),
    });
  }, 45_000);

  it('4. Java compilation error records compilationTimeMs and sets runtimeMs to 0', async () => {
    const brokenCode = `
public class Main {
  public static void main(String[] args) {
    int x = "not an int"
    System.out.println(x);
  }
}`;
    const res = await IsolatedRunner.executeCode(
      'java',
      brokenCode,
      [{ id: 'j4', input: '', expectedOutput: 'ok', isPublic: true, weight: 10 }],
      3000,
      128
    );

    expect(res.overallStatus).toBe('COMPILATION_ERROR');
    expect(res.compilerError).toBeTruthy();
    expect(res.compilationTimeMs!).toBeGreaterThan(0);
    expect(res.runtimeMs).toBe(0);
    expect(res.testResults[0].runtimeMs).toBe(0);
    expect(res.testResults[0].status).toBe('COMPILATION_ERROR');
    console.log('[TIMING] Java compile error:', {
      compilationTimeMs: res.compilationTimeMs,
      runtimeMs: res.runtimeMs,
    });
  }, 30_000);

  it('5. Java runtime exception preserves error reporting and separates compilationTimeMs', async () => {
    const runtimeErrCode = `
public class Main {
  public static void main(String[] args) {
    throw new ArithmeticException("boom");
  }
}`;
    const res = await IsolatedRunner.executeCode(
      'java',
      runtimeErrCode,
      [{ id: 'j5', input: '', expectedOutput: 'ok', isPublic: true, weight: 10 }],
      3000,
      128
    );

    expect(res.overallStatus).toBe('RUNTIME_ERROR');
    expect(res.compilationTimeMs!).toBeGreaterThan(0);
    expect(res.testResults[0].errorMessage).toContain('ArithmeticException');
    expect(res.runtimeMs).toBeGreaterThanOrEqual(0);
    console.log('[TIMING] Java runtime error:', {
      compilationTimeMs: res.compilationTimeMs,
      runtimeMs: res.runtimeMs,
    });
  }, 30_000);

  it('6. Java infinite loop triggers TIME_LIMIT_EXCEEDED with runtimeMs equal to execution limit (not compile + limit)', async () => {
    const loopCode = `
public class Main {
  public static void main(String[] args) {
    while (true) {}
  }
}`;
    const timeLimitMs = 500;
    const t0 = process.hrtime.bigint();
    const res = await IsolatedRunner.executeCode(
      'java',
      loopCode,
      [{ id: 'j6', input: '', expectedOutput: 'ok', isPublic: true, weight: 10 }],
      timeLimitMs,
      128
    );
    const totalWallMs = Number(process.hrtime.bigint() - t0) / 1_000_000;

    expect(res.overallStatus).toBe('TIME_LIMIT_EXCEEDED');
    expect(res.compilationTimeMs!).toBeGreaterThan(0);
    expect(res.runtimeMs).toBe(timeLimitMs);
    expect(res.testResults[0].runtimeMs).toBe(timeLimitMs);
    expect(totalWallMs + 50).toBeGreaterThanOrEqual(res.compilationTimeMs! + res.runtimeMs);
    console.log('[TIMING] Java timeout:', {
      compilationTimeMs: res.compilationTimeMs,
      runtimeMs: res.runtimeMs,
      totalWallMs: Math.round(totalWallMs),
    });
  }, 30_000);

  it('7. Python, C, and C++ preserve correctness and report separate compilationTimeMs', async () => {
    const pyRes = await IsolatedRunner.executeCode(
      'python',
      'print(input().strip()[::-1])',
      [{ id: 'py1', input: 'abc', expectedOutput: 'cba', isPublic: true, weight: 10 }],
      3000,
      128
    );
    expect(pyRes.overallStatus).toBe('ACCEPTED');
    expect(pyRes.compilationTimeMs).toBe(0);
    expect(pyRes.runtimeMs).toBeGreaterThanOrEqual(0);

    const cRes = await IsolatedRunner.executeCode(
      'c',
      '#include <stdio.h>\nint main(){ int x; if(scanf("%d",&x)==1) printf("%d\\n", x*2); return 0; }',
      [{ id: 'c1', input: '21', expectedOutput: '42', isPublic: true, weight: 10 }],
      3000,
      128
    );
    expect(cRes.overallStatus).toBe('ACCEPTED');
    expect(cRes.compilationTimeMs!).toBeGreaterThan(0);
    expect(cRes.runtimeMs).toBe(cRes.testResults[0].runtimeMs);

    const cppRes = await IsolatedRunner.executeCode(
      'cpp',
      '#include <iostream>\nint main(){ int a, b; std::cin >> a >> b; std::cout << (a + b) << "\\n"; return 0; }',
      [{ id: 'cpp1', input: '14 28', expectedOutput: '42', isPublic: true, weight: 10 }],
      3000,
      128
    );
    expect(cppRes.overallStatus).toBe('ACCEPTED');
    expect(cppRes.compilationTimeMs!).toBeGreaterThan(0);
    expect(cppRes.runtimeMs).toBe(cppRes.testResults[0].runtimeMs);

    console.log('[TIMING] Regressions:', {
      python: { compile: pyRes.compilationTimeMs, run: pyRes.runtimeMs },
      c: { compile: cRes.compilationTimeMs, run: cRes.runtimeMs },
      cpp: { compile: cppRes.compilationTimeMs, run: cppRes.runtimeMs },
    });
  }, 45_000);

  it('8. Round 2 /api/questions/:id/run returns separate compilationTimeMs and runtimeMs without leaking hidden tests', async () => {
    const code = `
import java.util.Scanner;
public class Main {
  public static void main(String[] args) {
    Scanner sc = new Scanner(System.in);
    String name = sc.nextLine().trim();
    System.out.println("Hello, " + name + "!");
  }
}`;
    const res = await request(app)
      .post(`/api/questions/${questionId}/run`)
      .set('Authorization', `Bearer ${token}`)
      .send({ language: 'java', code });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.overallStatus).toBe('ACCEPTED');
    expect(typeof res.body.data.compilationTimeMs).toBe('number');
    expect(res.body.data.compilationTimeMs).toBeGreaterThan(0);
    expect(typeof res.body.data.runtimeMs).toBe('number');
    expect(res.body.data.runtimeMs).toBe(res.body.data.testResults[0].runtimeMs);
    expect(res.body.data.testResults).toHaveLength(1);
    expect(JSON.stringify(res.body)).not.toContain('SECRET_HIDDEN_INPUT_999');

    // After the Round 1/2 arena swap, Jumbled Code & Debugging UI lives in Round1.tsx
    const round1Source = fs.readFileSync(
      path.resolve(process.cwd(), '../client/src/pages/contest/Round1.tsx'),
      'utf8'
    );
    expect(round1Source).toContain('Compilation Time:');
    expect(round1Source).toContain('Execution Time:');
    expect(round1Source).toContain('runResults.compilationTimeMs');
  }, 30_000);
});
