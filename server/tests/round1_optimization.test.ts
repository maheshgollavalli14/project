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
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import { OptimizationEvaluatorService } from '../src/services/optimizationEvaluator.service.js';
import { ContestService } from '../src/services/contest.service.js';
import { QualificationService } from '../src/services/qualification.service.js';

describe('CODEBREAK Round 2 Multi-Language Optimization Suite', () => {
  const adminEmail = 'r1_opt_admin@codebreak.dev';
  const participant1Email = 'r1_opt_p1@codebreak.dev';
  const participant2Email = 'r1_opt_p2@codebreak.dev';
  const participant3Email = 'r1_opt_p3@codebreak.dev';

  let adminId: string;
  let p1Id: string;
  let p2Id: string;
  let p3Id: string;

  let adminToken: string;
  let p1Token: string;
  let p2Token: string;
  let p3Token: string;

  let contestId: string;
  let round1Id: string;
  let round2Id: string;
  let round3Id: string;

  let qAllLangsId: string;
  let qPyOnlyId: string;
  let qCOnlyId: string;
  let qCppOnlyId: string;
  let qJavaOnlyId: string;
  let qSubsetId: string;
  let r1QuestionId: string;

  const cleanupAll = async () => {
    const emails = [adminEmail, participant1Email, participant2Email, participant3Email];
    const users = await prisma.user.findMany({ where: { email: { in: emails } }, select: { id: true } });
    const userIds = users.map((u) => u.id);

    if (userIds.length > 0) {
      await prisma.questionHintUsage.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.questionLanguageDraft.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.violation.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.submission.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.savedCode.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.score.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.participantRoundProgress.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.userSession.deleteMany({ where: { userId: { in: userIds } } });
    }
    if (contestId) {
      await prisma.auditLog.deleteMany({
        where: { actorEmail: { in: emails } },
      });
      await prisma.contest.deleteMany({ where: { id: contestId } });
    }
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
  };

  beforeAll(async () => {
    const oldContests = await prisma.contest.findMany({
      where: { title: 'Round 2 Optimization Verification Contest' },
      select: { id: true },
    });
    for (const oc of oldContests) {
      await prisma.contest.deleteMany({ where: { id: oc.id } });
    }
    await cleanupAll();

    const hash = await bcrypt.hash('Test@1234', 10);
    const admin = await prisma.user.create({
      data: {
        email: adminEmail,
        passwordHash: hash,
        role: Role.ADMIN,
        profile: { create: { fullName: 'Opt Admin', college: 'Test Inst', phone: '9000000000', participantId: 'CB-OPT-ADM' } },
      },
    });
    adminId = admin.id;

    const p1 = await prisma.user.create({
      data: {
        email: participant1Email,
        passwordHash: hash,
        role: Role.PARTICIPANT,
        profile: { create: { fullName: 'Opt P1', college: 'Test Inst', phone: '9000000001', participantId: 'CB-OPT-001' } },
      },
    });
    p1Id = p1.id;

    const p2 = await prisma.user.create({
      data: {
        email: participant2Email,
        passwordHash: hash,
        role: Role.PARTICIPANT,
        profile: { create: { fullName: 'Opt P2', college: 'Test Inst', phone: '9000000002', participantId: 'CB-OPT-002' } },
      },
    });
    p2Id = p2.id;

    const p3 = await prisma.user.create({
      data: {
        email: participant3Email,
        passwordHash: hash,
        role: Role.PARTICIPANT,
        profile: { create: { fullName: 'Opt P3', college: 'Test Inst', phone: '9000000003', participantId: 'CB-OPT-003' } },
      },
    });
    p3Id = p3.id;

    const now = new Date();
    const contest = await prisma.contest.create({
      data: {
        title: 'Round 2 Optimization Verification Contest',
        description: 'Isolated integration test contest for Round 2 Optimization',
        status: ContestStatus.ACTIVE,
        qualificationCutoff: 40,
        rounds: {
          create: [
            {
              roundNumber: 1,
              title: 'Round 1: Jumbled Code & Debugging Arena',
              description: 'Jumbled & Debugging Round',
              type: RoundType.DEBUGGING_JUMBLED,
              durationMinutes: 45,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now.getTime() - 60000),
              endTime: new Date(now.getTime() + 3600000),
            },
            {
              roundNumber: 2,
              title: 'Round 2: Algorithmic Optimization Arena',
              description: 'Optimization Programming Round',
              type: RoundType.OPTIMIZATION,
              durationMinutes: 45,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now.getTime() - 60000),
              endTime: new Date(now.getTime() + 3600000),
            },
            {
              roundNumber: 3,
              title: 'Round 3: Grand Finale',
              description: 'Existing Round 3',
              type: RoundType.FINAL_CODING,
              durationMinutes: 60,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now.getTime() - 60000),
              endTime: new Date(now.getTime() + 3600000),
            },
          ],
        },
      },
      include: { rounds: true },
    });
    contestId = contest.id;
    round1Id = contest.rounds.find((r) => r.roundNumber === 1)!.id;
    round2Id = contest.rounds.find((r) => r.roundNumber === 2)!.id;
    round3Id = contest.rounds.find((r) => r.roundNumber === 3)!.id;

    // Seed 1 question in Round 1 (Jumbled) and Round 3 to confirm existing rounds remain intact
    const r1q = await prisma.question.create({
      data: {
        roundId: round1Id,
        orderNumber: 1,
        title: 'R1 Regression Check',
        description: 'Print sum of 2 numbers',
        type: QuestionType.JUMBLED,
        difficulty: Difficulty.EASY,
        points: 30,
        allowedLanguages: 'python,cpp,java,c',
        initialCode: 'a,b=map(int,input().split())\nprint(a+b)',
        testCases: { create: [{ input: '3 4', expectedOutput: '7', isPublic: true }] },
      },
    });
    r1QuestionId = r1q.id;

    await prisma.question.create({
      data: {
        roundId: round3Id,
        orderNumber: 1,
        title: 'R3 Regression Check',
        description: 'Finale check',
        type: QuestionType.CODING,
        difficulty: Difficulty.HARD,
        points: 50,
        allowedLanguages: 'python,cpp,java',
        testCases: { create: [{ input: '1', expectedOutput: '1', isPublic: true }] },
      },
    });

    const login = async (email: string) => {
      const res = await request(app).post('/api/auth/login').send({ email, password: 'Test@1234' });
      expect(res.status).toBe(200);
      return res.body.data.token as string;
    };

    adminToken = await login(adminEmail);
    p1Token = await login(participant1Email);
    p2Token = await login(participant2Email);
    p3Token = await login(participant3Email);
  });

  afterAll(async () => {
    await cleanupAll();
  });

  describe('A. Admin Optimization Configuration & Language Filtering', () => {
    it('Creates an Optimization question with all 4 languages, starter codes, 3 hints, and multi-size tests', async () => {
      // Build medium and large sum-array test cases: N integers sum
      const nMed = 1500;
      const arrMed = Array.from({ length: nMed }, () => 1).join(' ');
      const nLarge = 6000;
      const arrLarge = Array.from({ length: nLarge }, () => 2).join(' ');

      const res = await request(app)
        .post('/api/admin/questions')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          roundId: round2Id,
          title: 'Prefix Sum Optimization',
          description: 'Read N and N integers, print the total sum.',
          inputFormat: 'Line 1: N\nLine 2: N integers',
          outputFormat: 'Single integer sum',
          constraints: '1 <= N <= 10^5',
          type: 'OPTIMIZATION',
          difficulty: 'EASY',
          points: 30,
          timeLimitMs: 1500,
          memoryLimitMb: 128,
          initialTimeComplexity: 'O(n^2)',
          targetTimeComplexity: 'O(n)',
          initialSpaceComplexity: 'O(n)',
          targetSpaceComplexity: 'O(1)',
          allowedLanguages: 'python,c,cpp,java',
          starterCodes: {
            python: 'n = int(input())\narr = list(map(int, input().split()))\nans = 0\nfor i in range(n):\n    ans += arr[i]\nprint(ans)',
            c: '#include <stdio.h>\nint main(){ int n; scanf("%d",&n); long long s=0,x; for(int i=0;i<n;i++){ scanf("%lld",&x); s+=x; } printf("%lld\\n",s); return 0; }',
            cpp: '#include <iostream>\nusing namespace std;\nint main(){ int n; cin>>n; long long s=0,x; for(int i=0;i<n;i++){ cin>>x; s+=x; } cout<<s<<"\\n"; return 0; }',
            java: 'import java.util.*;\npublic class Main { public static void main(String[] args){ Scanner sc = new Scanner(System.in); int n=sc.nextInt(); long s=0; for(int i=0;i<n;i++) s+=sc.nextLong(); System.out.println(s); } }',
          },
          hints: [
            { order: 1, text: 'Accumulate values in a single pass.', penalty: 2 },
            { order: 2, text: 'Use 64-bit integer sums to avoid overflow.', penalty: 4 },
            { order: 3, text: 'Avoid O(n^2) nested re-scans.', penalty: 6 },
          ],
          testCases: [
            { input: '3\n1 2 3', expectedOutput: '6', isPublic: true, isPerformance: false, inputSize: 3, weight: 1 },
            { input: `${nMed}\n${arrMed}`, expectedOutput: `${nMed}`, isPublic: false, isPerformance: true, inputSize: nMed, weight: 1 },
            { input: `${nLarge}\n${arrLarge}`, expectedOutput: `${nLarge * 2}`, isPublic: false, isPerformance: true, inputSize: nLarge, weight: 1 },
          ],
        });

      expect(res.status).toBe(201);
      expect(res.body.data.question.type).toBe('OPTIMIZATION');
      expect(res.body.data.question.allowedLanguages).toBe('python,c,cpp,java');
      qAllLangsId = res.body.data.question.id;
    });

    it('Creates single-language (Python, C, C++, Java) and subset (python,cpp) questions', async () => {
      const createLangQ = async (title: string, langs: string, starters: Record<string, string>) => {
        const res = await request(app)
          .post('/api/admin/questions')
          .set('Authorization', `Bearer ${adminToken}`)
          .send({
            roundId: round2Id,
            title,
            description: 'Echo input integer multiplied by 2.',
            type: 'OPTIMIZATION',
            points: 20,
            timeLimitMs: 1500,
            memoryLimitMb: 128,
            allowedLanguages: langs,
            starterCodes: starters,
            testCases: [
              { input: '21', expectedOutput: '42', isPublic: true, isPerformance: false, inputSize: 1 },
              { input: '50', expectedOutput: '100', isPublic: false, isPerformance: false, inputSize: 1 },
            ],
          });
        expect(res.status).toBe(201);
        return res.body.data.question.id as string;
      };

      qPyOnlyId = await createLangQ('Py Only Q', 'python', {
        python: 'x = int(input())\nprint(x * 2)',
      });
      qCOnlyId = await createLangQ('C Only Q', 'c', {
        c: '#include <stdio.h>\nint main(){ int x; scanf("%d",&x); printf("%d\\n", x*2); return 0; }',
      });
      qCppOnlyId = await createLangQ('Cpp Only Q', 'cpp', {
        cpp: '#include <iostream>\nusing namespace std;\nint main(){ int x; cin>>x; cout<<(x*2)<<"\\n"; return 0; }',
      });
      qJavaOnlyId = await createLangQ('Java Only Q', 'java', {
        java: 'import java.util.*;\npublic class Main { public static void main(String[] args){ Scanner sc=new Scanner(System.in); int x=sc.nextInt(); System.out.println(x*2); } }',
      });
      qSubsetId = await createLangQ('Subset Py+Cpp Q', 'python,cpp', {
        python: 'print(int(input())*2)',
        cpp: '#include <iostream>\nusing namespace std;\nint main(){ int x; cin>>x; cout<<(x*2)<<"\\n"; return 0; }',
      });
    });

    it('Participant GET /api/rounds/:id returns exact enabled starterCodes, locked hints masked, and no hidden tests', async () => {
      const res = await request(app)
        .get(`/api/rounds/${round2Id}`)
        .set('Authorization', `Bearer ${p1Token}`);

      expect(res.status).toBe(200);
      const questions: any[] = res.body.data.round.questions;
      const subsetQ = questions.find((q) => q.id === qSubsetId);
      expect(subsetQ.allowedLanguageList).toEqual(['python', 'cpp']);
      expect(Object.keys(subsetQ.starterCodes).sort()).toEqual(['cpp', 'python']);

      const allQ = questions.find((q) => q.id === qAllLangsId);
      expect(allQ.allowedLanguageList).toEqual(['python', 'c', 'cpp', 'java']);
      expect(allQ.testCases.length).toBe(1); // Only public test case exposed
      expect(allQ.hints).toEqual([
        { order: 1, penalty: 2, unlocked: false, text: null },
        { order: 2, penalty: 4, unlocked: false, text: null },
        { order: 3, penalty: 6, unlocked: false, text: null },
      ]);
    });

    it('Admin edits optimization metadata cleanly via PATCH /api/admin/questions/:id', async () => {
      const res = await request(app)
        .patch(`/api/admin/questions/${qSubsetId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetTimeComplexity: 'O(1)' });

      expect(res.status).toBe(200);
      expect(res.body.data.question.targetTimeComplexity).toBe('O(1)');
    });
  });

  describe('B. Language Validation & Independent Multi-Language Draft Persistence', () => {
    it('Rejects disallowed language on save, run, and submit with 400 LANGUAGE_NOT_ALLOWED', async () => {
      const saveRes = await request(app)
        .post(`/api/questions/${qSubsetId}/save`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'java', code: 'public class Main {}' });
      expect(saveRes.status).toBe(400);
      expect(saveRes.body.code).toBe('LANGUAGE_NOT_ALLOWED');

      const runRes = await request(app)
        .post(`/api/questions/${qPyOnlyId}/run`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'c', code: 'int main(){return 0;}' });
      expect(runRes.status).toBe(400);
      expect(runRes.body.code).toBe('LANGUAGE_NOT_ALLOWED');

      const subRes = await request(app)
        .post(`/api/questions/${qCOnlyId}/submit`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'python', code: 'print(42)' });
      expect(subRes.status).toBe(400);
      expect(subRes.body.code).toBe('LANGUAGE_NOT_ALLOWED');
    });

    it('Preserves independent drafts across all 4 languages, refresh, participants, and questions', async () => {
      const pyDraft = '# p1 python draft\nprint("py")';
      const cDraft = '/* p1 c draft */\nint main(){return 0;}';
      const cppDraft = '// p1 cpp draft\nint main(){return 0;}';
      const javaDraft = '// p1 java draft\npublic class Main { public static void main(String[] a){} }';

      await request(app).post(`/api/questions/${qAllLangsId}/save`).set('Authorization', `Bearer ${p1Token}`).send({ language: 'python', code: pyDraft });
      await request(app).post(`/api/questions/${qAllLangsId}/save`).set('Authorization', `Bearer ${p1Token}`).send({ language: 'c', code: cDraft });
      await request(app).post(`/api/questions/${qAllLangsId}/save`).set('Authorization', `Bearer ${p1Token}`).send({ language: 'cpp', code: cppDraft });
      await request(app).post(`/api/questions/${qAllLangsId}/save`).set('Authorization', `Bearer ${p1Token}`).send({ language: 'java', code: javaDraft });

      // P2 writes different python code on same question, and P1 writes on another question
      await request(app).post(`/api/questions/${qAllLangsId}/save`).set('Authorization', `Bearer ${p2Token}`).send({ language: 'python', code: '# p2 isolated python' });
      await request(app).post(`/api/questions/${qPyOnlyId}/save`).set('Authorization', `Bearer ${p1Token}`).send({ language: 'python', code: '# p1 qPyOnly draft' });

      // Switch active language back to Python by calling save with Python draft again (or inspect GET /rounds/:id simulating refresh)
      const refreshP1 = await request(app).get(`/api/rounds/${round2Id}`).set('Authorization', `Bearer ${p1Token}`);
      expect(refreshP1.status).toBe(200);
      const qAllP1 = refreshP1.body.data.round.questions.find((q: any) => q.id === qAllLangsId);
      const qPyP1 = refreshP1.body.data.round.questions.find((q: any) => q.id === qPyOnlyId);

      expect(qAllP1.languageDrafts.python).toBe(pyDraft);
      expect(qAllP1.languageDrafts.c).toBe(cDraft);
      expect(qAllP1.languageDrafts.cpp).toBe(cppDraft);
      expect(qAllP1.languageDrafts.java).toBe(javaDraft);
      expect(qPyP1.languageDrafts.python).toBe('# p1 qPyOnly draft');

      const refreshP2 = await request(app).get(`/api/rounds/${round2Id}`).set('Authorization', `Bearer ${p2Token}`);
      const qAllP2 = refreshP2.body.data.round.questions.find((q: any) => q.id === qAllLangsId);
      expect(qAllP2.languageDrafts.python).toBe('# p2 isolated python');
      expect(qAllP2.languageDrafts.c).toBeUndefined();
    });
  });

  describe('C. Multi-Language Compiler Execution, Errors, Timeouts, Memory & Concurrency', () => {
    it('Runs valid Hello World / arithmetic programs in Python, C, C++, and Java through /run', async () => {
      const pyRun = await request(app)
        .post(`/api/questions/${qPyOnlyId}/run`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'python', code: 'print(int(input()) * 2)' });
      expect(pyRun.status).toBe(200);
      expect(pyRun.body.data.overallStatus).toBe('ACCEPTED');
      expect(pyRun.body.data.testResults[0].actualOutput).toBe('42');

      const cRun = await request(app)
        .post(`/api/questions/${qCOnlyId}/run`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({
          language: 'c',
          code: '#include <stdio.h>\nint main(){ int x; scanf("%d",&x); printf("%d\\n", x*2); return 0; }',
        });
      expect(cRun.status).toBe(200);
      expect(cRun.body.data.overallStatus).toBe('ACCEPTED');

      const cppRun = await request(app)
        .post(`/api/questions/${qCppOnlyId}/run`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({
          language: 'cpp',
          code: '#include <iostream>\nusing namespace std;\nint main(){ int x; cin>>x; cout<<(x*2)<<"\\n"; return 0; }',
        });
      expect(cppRun.status).toBe(200);
      expect(cppRun.body.data.overallStatus).toBe('ACCEPTED');

      const javaRun = await request(app)
        .post(`/api/questions/${qJavaOnlyId}/run`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({
          language: 'java',
          code: 'import java.util.*;\npublic class Main { public static void main(String[] args){ Scanner sc=new Scanner(System.in); int x=sc.nextInt(); System.out.println(x*2); } }',
        });
      expect(javaRun.status).toBe(200);
      expect(javaRun.body.data.overallStatus).toBe('ACCEPTED');
    }, 30000);

    it('Detects compilation errors, runtime errors, timeout limit, memory limit, and bounded concurrency', async () => {
      const ce = await IsolatedRunner.executeCode(
        'cpp',
        '#include <iostream>\nint main(){ broken_syntax return 0; }',
        [{ id: 't1', input: '1', expectedOutput: '1', isPublic: true, weight: 1 }],
        1500,
        128
      );
      expect(ce.overallStatus).toBe('COMPILATION_ERROR');

      // Fast-exiting C binary that ignores large stdin must return WRONG_ANSWER without EPIPE crash
      const largeIgnoredStdin = Array.from({ length: 10000 }, (_, i) => i).join(' ');
      const fastExitWrong = await IsolatedRunner.executeCode(
        'c',
        '#include <stdio.h>\nint main(){ printf("wrong\\n"); return 0; }',
        [{ id: 't_epipe', input: largeIgnoredStdin, expectedOutput: '42', isPublic: true, weight: 1 }],
        1500,
        128
      );
      expect(fastExitWrong.overallStatus).toBe('WRONG_ANSWER');

      const re = await IsolatedRunner.executeCode(
        'python',
        'x = 1 / 0\nprint(x)',
        [{ id: 't1', input: '1', expectedOutput: '1', isPublic: true, weight: 1 }],
        1500,
        128
      );
      expect(re.overallStatus).toBe('RUNTIME_ERROR');

      const tle = await IsolatedRunner.executeCode(
        'python',
        'while True:\n    pass',
        [{ id: 't1', input: '1', expectedOutput: '1', isPublic: true, weight: 1 }],
        500,
        128
      );
      expect(tle.overallStatus).toBe('TIME_LIMIT_EXCEEDED');

      const mle = await IsolatedRunner.executeCode(
        'python',
        'import time\na = bytearray(60 * 1024 * 1024)\na[0] = 1\na[-1] = 1\ntime.sleep(0.5)\nprint(len(a))',
        [{ id: 't1', input: '1', expectedOutput: '1', isPublic: true, weight: 1 }],
        3000,
        32
      );
      expect(mle.overallStatus).toBe('RUNTIME_ERROR');
      expect(mle.testResults[0].errorMessage).toContain('Memory Limit Exceeded');

      // 4 simultaneous runs should be cleanly bounded and all complete without crashing
      const concurrent = await Promise.all(
        [1, 2, 3, 4].map((i) =>
          IsolatedRunner.executeCode(
            'python',
            `print(${i} * 10)`,
            [{ id: `tc_${i}`, input: '', expectedOutput: String(i * 10), isPublic: true, weight: 1 }],
            2000,
            128
          )
        )
      );
      expect(concurrent.every((r) => r.overallStatus === 'ACCEPTED')).toBe(true);
    }, 30000);
  });

  describe('D. Sequential Hints, Fair Evaluation Calibration, Submission Locking & Auto-Submit', () => {
    it('Enforces sequential hint unlocking (1 -> 2 -> 3), no double-charge, and persistence across refresh', async () => {
      // Trying hint 2 before hint 1 must fail
      const skipRes = await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/2/unlock`)
        .set('Authorization', `Bearer ${p1Token}`);
      expect(skipRes.status).toBe(400);
      expect(skipRes.body.code).toBe('HINT_SEQUENCE_REQUIRED');

      // Unlock Hint 1 (penalty 2)
      const h1 = await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/1/unlock`)
        .set('Authorization', `Bearer ${p1Token}`);
      expect(h1.status).toBe(200);
      expect(h1.body.data.hint.text).toBe('Accumulate values in a single pass.');
      expect(h1.body.data.totalHintPenalty).toBe(2);

      // Re-requesting Hint 1 is idempotent and does NOT double-charge
      const h1Again = await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/1/unlock`)
        .set('Authorization', `Bearer ${p1Token}`);
      expect(h1Again.status).toBe(200);
      expect(h1Again.body.data.totalHintPenalty).toBe(2);

      // Unlock Hint 2 (penalty 4 => total 6)
      const h2 = await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/2/unlock`)
        .set('Authorization', `Bearer ${p1Token}`);
      expect(h2.status).toBe(200);
      expect(h2.body.data.totalHintPenalty).toBe(6);

      // Switching language and refreshing round keeps unlocked hints and penalty intact
      await request(app)
        .post(`/api/questions/${qAllLangsId}/save`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'cpp', code: '// switched lang after hints' });

      const refresh = await request(app)
        .get(`/api/rounds/${round2Id}`)
        .set('Authorization', `Bearer ${p1Token}`);
      const qAll = refresh.body.data.round.questions.find((q: any) => q.id === qAllLangsId);
      expect(qAll.totalHintPenalty).toBe(6);
      expect(qAll.hints[0].unlocked).toBe(true);
      expect(qAll.hints[1].unlocked).toBe(true);
      expect(qAll.hints[2].unlocked).toBe(false);
      expect(qAll.hints[2].text).toBeNull();
    });

    it('OptimizationEvaluatorService never rewards incorrect fast solutions and calibrates languages fairly', () => {
      const sampleTestCases = [
        { id: 't1', input: '3\n1 2 3', expectedOutput: '6', isPublic: true, weight: 1 },
        { id: 't2', input: '1500\n...', expectedOutput: '1500', isPublic: false, weight: 1 },
        { id: 't3', input: '6000\n...', expectedOutput: '12000', isPublic: false, weight: 1 },
      ];
      const inputSizes = new Map<string, number | null>([
        ['t1', 3],
        ['t2', 1500],
        ['t3', 6000],
      ]);

      const incorrectFast = OptimizationEvaluatorService.evaluate({
        language: 'c',
        maxPoints: 30,
        timeLimitMs: 1500,
        memoryLimitMb: 128,
        totalHintPenalty: 0,
        unlockedHintsCount: 0,
        execution: {
          overallStatus: 'WRONG_ANSWER',
          score: 1,
          totalScore: 3,
          passedTests: 1,
          totalTests: 3,
          runtimeMs: 1,
          memoryKb: 1024,
          testResults: [
            { testCaseId: 't1', isPublic: true, passed: true, runtimeMs: 1, status: 'ACCEPTED' },
            { testCaseId: 't2', isPublic: false, passed: false, runtimeMs: 1, status: 'WRONG_ANSWER' },
            { testCaseId: 't3', isPublic: false, passed: false, runtimeMs: 1, status: 'WRONG_ANSWER' },
          ],
        },
        testCases: sampleTestCases,
        inputSizes,
      });
      expect(incorrectFast.metadata.efficiencyScore).toBe(0);
      expect(incorrectFast.finalScore).toBeLessThan(18);

      // Floor clamping to 0 when penalty exceeds earned score
      const clampedZero = OptimizationEvaluatorService.evaluate({
        language: 'python',
        maxPoints: 30,
        timeLimitMs: 1500,
        memoryLimitMb: 128,
        totalHintPenalty: 50,
        unlockedHintsCount: 3,
        execution: {
          overallStatus: 'WRONG_ANSWER',
          score: 0,
          totalScore: 3,
          passedTests: 0,
          totalTests: 3,
          runtimeMs: 10,
          memoryKb: 1024,
          testResults: [],
        },
        testCases: sampleTestCases,
        inputSizes,
      });
      expect(clampedZero.finalScore).toBe(0);

      // Python optimal scaling: calibrated compute runtime awards Optimal full score
      const pyOptimal = OptimizationEvaluatorService.evaluate({
        language: 'python',
        maxPoints: 30,
        timeLimitMs: 1500,
        memoryLimitMb: 128,
        totalHintPenalty: 0,
        unlockedHintsCount: 0,
        execution: {
          overallStatus: 'ACCEPTED',
          score: 3,
          totalScore: 3,
          passedTests: 3,
          totalTests: 3,
          runtimeMs: 25,
          memoryKb: 8192,
          testResults: [
            { testCaseId: 't1', isPublic: true, passed: true, runtimeMs: 20, status: 'ACCEPTED' },
            { testCaseId: 't2', isPublic: false, passed: true, runtimeMs: 22, status: 'ACCEPTED' },
            { testCaseId: 't3', isPublic: false, passed: true, runtimeMs: 25, status: 'ACCEPTED' },
          ],
        },
        testCases: sampleTestCases,
        inputSizes,
      });
      expect(pyOptimal.finalScore).toBe(30);
      expect(pyOptimal.metadata.efficiencyTier).toBe('OPTIMAL');
    });

    it('Submits in chosen language, locks question against re-submit/edit/hints, and exposes breakdown to Admin only', async () => {
      const optimalCpp = '#include <iostream>\nusing namespace std;\nint main(){ ios::sync_with_stdio(false); cin.tie(nullptr); int n; cin>>n; long long s=0,x; for(int i=0;i<n;i++){ cin>>x; s+=x; } cout<<s<<"\\n"; return 0; }';
      const subRes = await request(app)
        .post(`/api/questions/${qAllLangsId}/submit`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'cpp', code: optimalCpp });

      expect(subRes.status).toBe(201);
      expect(subRes.body.data.status).toBe('SUBMITTED');
      expect(subRes.body.data.isQuestionSubmitted).toBe(true);
      expect(subRes.body.data.language).toBe('cpp');
      // Verify participant response NEVER leaks score/verdict/hidden tests
      expect(subRes.body.data.score).toBeUndefined();
      expect(subRes.body.data.evaluationMetadata).toBeUndefined();
      expect(subRes.body.data.testResults).toBeUndefined();

      // Re-submit on same question blocked with 409
      const dupRes = await request(app)
        .post(`/api/questions/${qAllLangsId}/submit`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'python', code: 'print(0)' });
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.code).toBe('QUESTION_ALREADY_SUBMITTED');

      // Hint unlock and save blocked after submission
      const hintAfter = await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/3/unlock`)
        .set('Authorization', `Bearer ${p1Token}`);
      expect(hintAfter.status).toBe(403);

      const saveAfter = await request(app)
        .post(`/api/questions/${qAllLangsId}/save`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'cpp', code: '// tamper' });
      expect(saveAfter.status).toBe(403);

      // Admin sees full optimization breakdown including -6 hint penalty (30 - 6 = 24)
      const adminSubs = await request(app)
        .get('/api/admin/submissions')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminSubs.status).toBe(200);
      const targetSub = adminSubs.body.data.submissions.find(
        (s: any) => s.id === subRes.body.data.submissionId
      );
      expect(targetSub).toBeDefined();
      expect(targetSub.language).toBe('cpp');
      expect(targetSub.hintPenalty).toBe(6);
      expect(targetSub.score).toBe(24);
      expect(targetSub.evaluationMetadata?.mode).toBe('OPTIMIZATION');
      expect(targetSub.evaluationMetadata?.finalScore).toBe(24);
    });

    it('Auto-submits active unsubmitted language draft on round finalize (preserving modified code, skipping unmodified starter)', async () => {
      // P3 unlocks Hint 1 (-2 penalty), saves optimized Python draft on qAllLangsId, and leaves other questions unmodified
      await request(app)
        .post(`/api/questions/${qAllLangsId}/hints/1/unlock`)
        .set('Authorization', `Bearer ${p3Token}`);

      await request(app)
        .post(`/api/questions/${qAllLangsId}/save`)
        .set('Authorization', `Bearer ${p3Token}`)
        .send({
          language: 'python',
          code: 'import sys\ndata=list(map(int,sys.stdin.read().split()))\nprint(sum(data[1:1+data[0]]))',
        });

      await ContestService.finalizeParticipantRound(p3Id, round2Id, contestId, 'MANUAL_FINAL_SUBMISSION', participant3Email);

      const subs = await prisma.submission.findMany({
        where: { userId: p3Id, roundId: round2Id },
      });
      // Only the modified question qAllLangsId was auto-submitted; unmodified starter drafts were not evaluated as submissions
      expect(subs.length).toBe(1);
      expect(subs[0].questionId).toBe(qAllLangsId);
      expect(subs[0].status).toBe('ACCEPTED');
      expect(subs[0].language).toBe('python');
      expect(subs[0].hintPenalty).toBe(2);
      const evalMeta = subs[0].evaluationMetadata as Record<string, any>;
      expect(evalMeta?.mode).toBe('OPTIMIZATION');
      expect(subs[0].score).toBe(Math.max(0, Number(evalMeta?.rawScoreBeforeHints || 0) - 2));
      expect(subs[0].score).toBeLessThanOrEqual(28);
    });

    it('Preserves Round 1 submissions & Round 3 Qualification using combined Round 1 + Round 2 scores', async () => {
      // P1 solves Round 1 regression problem cleanly (30 pts -> P1 leads over P3)
      const r1Sub = await request(app)
        .post(`/api/questions/${r1QuestionId}/submit`)
        .set('Authorization', `Bearer ${p1Token}`)
        .send({ language: 'python', code: 'a,b=map(int,input().split())\nprint(a+b)' });
      expect(r1Sub.status).toBe(201);

      // Qualify top 1 individual score row -> P1 (Round 1 + Round 2 points)
      await QualificationService.calculateQualification(contestId, 1, adminEmail);

      const p1Access = await QualificationService.canUserAccessRound(3, contestId, p1Id);
      const p3Access = await QualificationService.canUserAccessRound(3, contestId, p3Id);
      expect(p1Access.allowed).toBe(true);
      expect(p3Access.allowed).toBe(false);
    });
  });
});
