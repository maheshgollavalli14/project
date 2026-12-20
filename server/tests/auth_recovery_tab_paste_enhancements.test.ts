import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import { io as SocketIOClient } from 'socket.io-client';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { hashPassword } from '../src/utils/passwordHash.js';
import { registerSocketHandlers } from '../src/sockets/index.js';
import { FullscreenTimerService } from '../src/services/fullscreenTimer.service.js';
import { Role, QuestionType, RoundStatus, ContestStatus, ParticipantRoundStatus, RoundType } from '@prisma/client';

describe('CODEBREAK Enhancements: Device Transfer, UI Audit, 5s Tab Countdown, Scoped R2/3 Paste', () => {
  const emailA = 'enh_test_user_a@codebreak.dev';
  const emailB = 'enh_test_user_b@codebreak.dev';
  const emailTab = 'enh_test_tab@codebreak.dev';
  const initialPassword = 'Password@123';

  let userAId: string;
  let userBId: string;
  let userTabId: string;
  let contestId: string;
  let round1Id: string;
  let round2Id: string;
  let r1QuestionId: string;
  let r1CorrectOptionId: string;
  let r2QuestionId: string;
  let r2Question2Id: string;

  let socketHttpServer: http.Server;
  let ioServer: SocketIOServer;
  let socketPort: number;

  beforeAll(async () => {
    const testEmails = [emailA, emailB, emailTab];

    await prisma.violation.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.auditLog.deleteMany({ where: { actorEmail: { in: testEmails } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.contest.deleteMany({ where: { title: 'CODEBREAK Enhancements Test Contest' } });
    await prisma.profile.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.user.deleteMany({ where: { email: { in: testEmails } } });

    const passwordHash = await hashPassword(initialPassword, 10);

    const uA = await prisma.user.create({
      data: {
        email: emailA,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Enhancement Tester A',
            college: 'CODEBREAK Lab',
            phone: '9000000001',
            participantId: 'CB-ENH-A1',
          },
        },
      },
    });
    userAId = uA.id;

    const uB = await prisma.user.create({
      data: {
        email: emailB,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Enhancement Tester B',
            college: 'CODEBREAK Lab',
            phone: '9000000002',
            participantId: 'CB-ENH-B1',
          },
        },
      },
    });
    userBId = uB.id;

    const uTab = await prisma.user.create({
      data: {
        email: emailTab,
        passwordHash,
        role: Role.PARTICIPANT,
        profile: {
          create: {
            fullName: 'Enhancement Tab Tester',
            college: 'CODEBREAK Lab',
            phone: '9000000003',
            participantId: 'CB-ENH-T1',
          },
        },
      },
    });
    userTabId = uTab.id;

    const contest = await prisma.contest.create({
      data: {
        title: 'CODEBREAK Enhancements Test Contest',
        description: 'Automated verification suite for CODEBREAK enhancements',
        status: ContestStatus.ACTIVE,
        qualificationCutoff: 20,
      },
    });
    contestId = contest.id;

    const r1 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 1,
        title: 'Round 1 Enhancement Test',
        description: 'Automated test round 1',
        type: RoundType.MCQ_OUTPUT_CODING,
        durationMinutes: 45,
        status: RoundStatus.ACTIVE,
        startTime: new Date(Date.now() - 5 * 60 * 1000),
        endTime: new Date(Date.now() + 40 * 60 * 1000),
        questions: {
          create: {
            type: QuestionType.MCQ,
            title: 'Array Index Check',
            description: 'Pick the valid index.',
            points: 10,
            orderNumber: 1,
            options: {
              create: [
                { text: '0', isCorrect: true, orderNumber: 1 },
                { text: '-1', isCorrect: false, orderNumber: 2 },
              ],
            },
          },
        },
      },
      include: { questions: { include: { options: true } } },
    });
    round1Id = r1.id;
    r1QuestionId = r1.questions[0].id;
    r1CorrectOptionId = r1.questions[0].options.find((o) => o.isCorrect)!.id;

    const r2 = await prisma.contestRound.create({
      data: {
        contestId,
        roundNumber: 2,
        title: 'Round 2 Tab Switch Test',
        description: 'Automated test round 2',
        type: RoundType.DEBUGGING_JUMBLED,
        durationMinutes: 60,
        status: RoundStatus.ACTIVE,
        startTime: new Date(Date.now() - 5 * 60 * 1000),
        endTime: new Date(Date.now() + 55 * 60 * 1000),
        questions: {
          create: [
            {
              type: QuestionType.DEBUGGING,
              title: 'Sum Two Numbers',
              description: 'Fix sum function.',
              points: 20,
              orderNumber: 1,
              initialCode: 'print(0)',
            },
            {
              type: QuestionType.DEBUGGING,
              title: 'Reverse Array',
              description: 'Fix reverse function.',
              points: 20,
              orderNumber: 2,
              initialCode: 'print([])',
            },
          ],
        },
      },
      include: { questions: { orderBy: { orderNumber: 'asc' } } },
    });
    round2Id = r2.id;
    r2QuestionId = r2.questions[0].id;
    r2Question2Id = r2.questions[1].id;

    // Spin up isolated Socket.IO test server bound to registerSocketHandlers
    socketHttpServer = http.createServer();
    ioServer = new SocketIOServer(socketHttpServer, { cors: { origin: '*' } });
    registerSocketHandlers(ioServer);
    await new Promise<void>((resolve) => {
      socketHttpServer.listen(0, '127.0.0.1', () => {
        const addr = socketHttpServer.address() as any;
        socketPort = addr.port;
        resolve();
      });
    });
  });

  afterEach(() => {
    FullscreenTimerService.clearAllUserCountdowns(userAId);
    FullscreenTimerService.clearAllUserCountdowns(userBId);
    FullscreenTimerService.clearAllUserCountdowns(userTabId);
  });

  afterAll(async () => {
    if (ioServer) {
      await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    }
    if (socketHttpServer?.listening) {
      await new Promise<void>((resolve) => socketHttpServer.close(() => resolve()));
    }

    const testEmails = [emailA, emailB, emailTab];
    await prisma.violation.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.auditLog.deleteMany({ where: { actorEmail: { in: testEmails } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: testEmails } } } });
    if (contestId) {
      await prisma.contest.delete({ where: { id: contestId } }).catch(() => {});
    }
    await prisma.profile.deleteMany({ where: { user: { email: { in: testEmails } } } });
    await prisma.user.deleteMany({ where: { email: { in: testEmails } } });
  });

  describe('FEATURE 1 — Logout From Other Device (Session Transfer & Attempt Auto-Submit)', () => {
    it('transfers session atomically, disconnects old socket, finalizes active round with drafts, and prevents duplicates', async () => {
      // 1. Login Device A
      const loginA = await request(app)
        .post('/api/auth/login')
        .send({ email: emailA, password: initialPassword });
      expect(loginA.status).toBe(200);
      const tokenA = loginA.body.data.token as string;
      const sessionAId = loginA.body.data.sessionId as string;

      // Connect Socket.IO on Device A
      const socketA = SocketIOClient(`http://127.0.0.1:${socketPort}`, {
        auth: { token: tokenA },
        transports: ['websocket'],
        reconnection: false,
      });
      await new Promise<void>((resolve, reject) => {
        socketA.on('connect', () => resolve());
        socketA.on('connect_error', (err) => reject(err));
      });

      const revokedPromise = new Promise<any>((resolve) => {
        socketA.on('session:revoked', (payload) => resolve(payload));
      });

      // Enter Round 1 and save a draft MCQ selection on Device A
      const roundRes = await request(app)
        .get(`/api/rounds/${round1Id}`)
        .set('Authorization', `Bearer ${tokenA}`);
      expect(roundRes.status).toBe(200);

      const saveRes = await request(app)
        .post(`/api/questions/${r1QuestionId}/save`)
        .set('Authorization', `Bearer ${tokenA}`)
        .send({ selectedOptionId: r1CorrectOptionId, language: 'text' });
      expect(saveRes.status).toBe(200);

      // 2. Concurrent login attempt on Device B hits 409 ACCOUNT_ALREADY_ACTIVE
      const loginB = await request(app)
        .post('/api/auth/login')
        .send({ email: emailA, password: initialPassword });
      expect(loginB.status).toBe(409);
      expect(loginB.body.code).toBe('ACCOUNT_ALREADY_ACTIVE');

      // Wrong password on logout-other-device must fail without revoking Device A
      const wrongTransfer = await request(app)
        .post('/api/auth/logout-other-device')
        .send({ email: emailA, password: 'WrongPassword!' });
      expect(wrongTransfer.status).toBe(401);

      const meAStillValid = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(meAStillValid.status).toBe(200);

      // 3. Fire two simultaneous logout-other-device calls to prove race safety & no duplicate submissions
      const [transfer1, transfer2] = await Promise.all([
        request(app)
          .post('/api/auth/logout-other-device')
          .send({ email: emailA, password: initialPassword }),
        request(app)
          .post('/api/auth/logout-other-device')
          .send({ email: emailA, password: initialPassword }),
      ]);
      expect(transfer1.status).toBe(200);
      expect(transfer2.status).toBe(200);

      const tokenB = transfer2.body.data.token as string;
      const revokedPayload = await revokedPromise;
      expect(revokedPayload.reason).toBe('LOGOUT_OTHER_DEVICE');
      socketA.close();

      // Old Session A is immediately rejected by HTTP API & Socket.IO
      const sessionAInDb = await prisma.userSession.findUnique({ where: { id: sessionAId } });
      expect(sessionAInDb?.isActive).toBe(false);
      expect(sessionAInDb?.revokedAt).not.toBeNull();

      const meAAfter = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenA}`);
      expect(meAAfter.status).toBe(401);

      // Reconnecting Socket A with Session A token must be rejected
      const reconnectErr = await new Promise<string>((resolve) => {
        const s = SocketIOClient(`http://127.0.0.1:${socketPort}`, {
          auth: { token: tokenA },
          transports: ['websocket'],
          reconnection: false,
        });
        s.on('connect', () => {
          s.close();
          resolve('UNEXPECTED_CONNECT');
        });
        s.on('connect_error', (err) => {
          s.close();
          resolve(err.message);
        });
      });
      expect(reconnectErr).toBe('SESSION_INVALID');

      // Only 1 active session remains for userAId
      const activeSessions = await prisma.userSession.findMany({
        where: { userId: userAId, isActive: true, revokedAt: null },
      });
      expect(activeSessions.length).toBe(1);
      expect(activeSessions[0].id).toBe(transfer2.body.data.sessionId);

      // Active Round 1 attempt was finalized, scored (10 pts), and locked without duplicate submissions
      const progress = await prisma.participantRoundProgress.findUnique({
        where: { userId_roundId: { userId: userAId, roundId: round1Id } },
      });
      expect(progress?.status).toBe(ParticipantRoundStatus.SUBMITTED);
      expect(progress?.lockedAt).not.toBeNull();

      const submissions = await prisma.submission.findMany({
        where: { userId: userAId, roundId: round1Id },
      });
      expect(submissions.length).toBe(1);
      expect(submissions[0].score).toBe(10);

      const roundScore = await prisma.score.findUnique({
        where: {
          contestId_roundId_userId: { contestId, roundId: round1Id, userId: userAId },
        },
      });
      expect(roundScore?.points).toBe(10);

      // Device B token works on /api/auth/me, and Round 1 remains locked
      const meB = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${tokenB}`);
      expect(meB.status).toBe(200);

      const lockedRetry = await request(app)
        .get(`/api/rounds/${round1Id}`)
        .set('Authorization', `Bearer ${tokenB}`);
      expect(lockedRetry.status).toBe(403);
      expect(lockedRetry.body.code).toBe('ROUND_LOCKED');

      // Audit log recorded security transfer
      const audit = await prisma.auditLog.findFirst({
        where: { actorId: userAId, action: 'LOGOUT_OTHER_DEVICE_TRANSFER' },
      });
      expect(audit).not.toBeNull();
    });
  });

  describe('EXCLUDED FEATURE CHECK — Forgot Password Routes Removed', () => {
    it('does not expose password recovery API routes', async () => {
      const forgotRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: emailB });
      expect(forgotRes.status).toBe(404);

      const verifyRes = await request(app).get('/api/auth/reset-password/verify?token=abc');
      expect(verifyRes.status).toBe(404);

      const resetRes = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: 'abc', newPassword: 'Password@999', confirmPassword: 'Password@999' });
      expect(resetRes.status).toBe(404);
    });
  });

  describe('FEATURE 4 — Tab-Switch 5-Second Countdown (Preserving 10-Second Fullscreen Countdown)', () => {
    it('enforces 5s server countdown for TAB_SWITCH, preserves 10s FULLSCREEN_EXIT, supports timely return, and auto-submits on timeout or 3rd strike', async () => {
      const loginTab = await request(app)
        .post('/api/auth/login')
        .send({ email: emailTab, password: initialPassword });
      expect(loginTab.status).toBe(200);
      const tokenTab = loginTab.body.data.token as string;

      // Start Round 2
      const roundRes = await request(app)
        .get(`/api/rounds/${round2Id}`)
        .set('Authorization', `Bearer ${tokenTab}`);
      expect(roundRes.status).toBe(200);

      // Fullscreen exit MUST remain 10 seconds
      const fsViolation = await request(app)
        .post('/api/violations')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ contestId, roundId: round2Id, type: 'FULLSCREEN_EXIT' });
      expect(fsViolation.status).toBe(201);
      expect(fsViolation.body.data.countdownSeconds).toBe(10);

      const fsReturn = await request(app)
        .post('/api/violations/fullscreen-return')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ roundId: round2Id });
      expect(fsReturn.status).toBe(200);
      expect(fsReturn.body.data.resumed).toBe(true);

      // Tab switch #1 MUST return 5-second countdown
      const tab1 = await request(app)
        .post('/api/violations')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ contestId, roundId: round2Id, questionId: r2QuestionId, type: 'TAB_SWITCH' });
      expect(tab1.status).toBe(201);
      expect(tab1.body.data.tabSwitchCount).toBe(1);
      expect(tab1.body.data.countdownSeconds).toBe(5);
      expect(tab1.body.data.isAutoSubmitted).toBe(false);

      // Duplicate rapid tab event within 1500ms does NOT increment tabSwitchCount
      const tab1Dup = await request(app)
        .post('/api/violations')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ contestId, roundId: round2Id, questionId: r2QuestionId, type: 'TAB_SWITCH' });
      expect(tab1Dup.status).toBe(200);
      expect(tab1Dup.body.data.tabSwitchCount).toBe(1);

      // Return within 5 seconds resumes smoothly
      const return1 = await request(app)
        .post('/api/violations/tab-return')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ roundId: round2Id });
      expect(return1.status).toBe(200);
      expect(return1.body.data.resumed).toBe(true);

      // Wait >1.6s past dedup window so strike 2 registers legitimately
      await new Promise((r) => setTimeout(r, 1650));

      const tab2 = await request(app)
        .post('/api/violations')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ contestId, roundId: round2Id, questionId: r2QuestionId, type: 'TAB_SWITCH' });
      expect(tab2.status).toBe(201);
      expect(tab2.body.data.tabSwitchCount).toBe(2);
      expect(tab2.body.data.countdownSeconds).toBe(5);

      const return2 = await request(app)
        .post('/api/violations/tab-return')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ roundId: round2Id });
      expect(return2.status).toBe(200);
      expect(return2.body.data.resumed).toBe(true);

      await new Promise((r) => setTimeout(r, 1650));

      // Strike #3 auto-submits and locks Round 2 immediately
      const tab3 = await request(app)
        .post('/api/violations')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ contestId, roundId: round2Id, questionId: r2QuestionId, type: 'TAB_SWITCH' });
      expect(tab3.status).toBe(201);
      expect(tab3.body.data.tabSwitchCount).toBe(3);
      expect(tab3.body.data.isAutoSubmitted).toBe(true);
      expect(tab3.body.data.isLocked).toBe(true);

      // Subsequent tab-return after lock returns 403 locked
      const returnAfterLock = await request(app)
        .post('/api/violations/tab-return')
        .set('Authorization', `Bearer ${tokenTab}`)
        .send({ roundId: round2Id });
      expect(returnAfterLock.status).toBe(403);
      expect(returnAfterLock.body.data.isLocked).toBe(true);
    }, 12000);

    it('auto-submits and locks via /api/violations/tab-timeout when 5-second countdown expires', async () => {
      const timeoutEmail = 'enh_test_tab_timeout@codebreak.dev';
      await prisma.violation.deleteMany({ where: { user: { email: timeoutEmail } } });
      await prisma.participantRoundProgress.deleteMany({ where: { user: { email: timeoutEmail } } });
      await prisma.auditLog.deleteMany({ where: { actorEmail: timeoutEmail } });
      await prisma.userSession.deleteMany({ where: { user: { email: timeoutEmail } } });
      await prisma.profile.deleteMany({ where: { user: { email: timeoutEmail } } });
      await prisma.user.deleteMany({ where: { email: timeoutEmail } });

      const passwordHash = await hashPassword(initialPassword, 10);
      const u = await prisma.user.create({
        data: {
          email: timeoutEmail,
          passwordHash,
          role: Role.PARTICIPANT,
          profile: {
            create: {
              fullName: 'Tab Timeout User',
              college: 'CODEBREAK Lab',
              phone: '9000000004',
              participantId: 'CB-ENH-T2',
            },
          },
        },
      });

      try {
        const loginRes = await request(app)
          .post('/api/auth/login')
          .send({ email: timeoutEmail, password: initialPassword });
        expect(loginRes.status).toBe(200);
        const token = loginRes.body.data.token as string;

        await request(app)
          .get(`/api/rounds/${round2Id}`)
          .set('Authorization', `Bearer ${token}`);

        const v1 = await request(app)
          .post('/api/violations')
          .set('Authorization', `Bearer ${token}`)
          .send({ contestId, roundId: round2Id, type: 'TAB_SWITCH' });
        expect(v1.status).toBe(201);
        expect(v1.body.data.countdownSeconds).toBe(5);

        const timeoutRes = await request(app)
          .post('/api/violations/tab-timeout')
          .set('Authorization', `Bearer ${token}`)
          .send({ contestId, roundId: round2Id });
        expect(timeoutRes.status).toBe(200);
        expect(timeoutRes.body.data.isAutoSubmitted).toBe(true);
        expect(timeoutRes.body.data.isLocked).toBe(true);
        expect(timeoutRes.body.data.reason).toBe('AUTOMATIC_TAB_SWITCH_VIOLATION');

        const progress = await prisma.participantRoundProgress.findUnique({
          where: { userId_roundId: { userId: u.id, roundId: round2Id } },
        });
        expect(progress?.status).toBe(ParticipantRoundStatus.SUBMITTED);
        expect(progress?.lockedAt).not.toBeNull();
      } finally {
        await prisma.violation.deleteMany({ where: { userId: u.id } });
        await prisma.participantRoundProgress.deleteMany({ where: { userId: u.id } });
        await prisma.auditLog.deleteMany({ where: { actorId: u.id } });
        await prisma.userSession.deleteMany({ where: { userId: u.id } });
        await prisma.profile.deleteMany({ where: { userId: u.id } });
        await prisma.user.delete({ where: { id: u.id } }).catch(() => {});
      }
    });
  });

  describe('FEATURES 2 & 4 — Restored Public Registration UI, Contact/Forgot-Password Removal, R2/R3 Paste & Isolation', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');

    it('retains /register UI across Navbar, Home, Login, and AppRouter; removes Accept Rules & Register from Rules; keeps Dashboard nav and Home/About cleanup', () => {
      const filesWithRegister = [
        'components/Navbar.tsx',
        'pages/Home.tsx',
        'pages/Login.tsx',
        'router/AppRouter.tsx',
      ];

      for (const rel of filesWithRegister) {
        const content = fs.readFileSync(path.join(clientRoot, rel), 'utf8');
        expect(content).toContain('/register');
        expect(content).not.toContain('/contact');
        expect(content).not.toContain('mailto:support@codebreak.dev');
        expect(content).not.toContain('/forgot-password');
        expect(content).not.toContain('/reset-password');
      }

      const rulesContent = fs.readFileSync(path.join(clientRoot, 'pages/Rules.tsx'), 'utf8');
      expect(rulesContent).toContain('Official Rules & Regulations');
      expect(rulesContent).not.toContain('/register');
      expect(rulesContent).not.toContain('Accept Rules');

      const navContent = fs.readFileSync(path.join(clientRoot, 'components/Navbar.tsx'), 'utf8');
      expect(navContent).toContain("name: 'Dashboard'");
      expect(navContent).toContain("path: '/dashboard'");
      expect(navContent).toContain('Admin Panel');

      const homeContent = fs.readFileSync(path.join(clientRoot, 'pages/Home.tsx'), 'utf8');
      expect(homeContent).not.toContain('/login');
      expect(homeContent).not.toContain('Sign in Arena');
      expect(homeContent).not.toContain('SIGN IN TO ARENA');
      expect(homeContent).toContain('Enter Round 1 Arena');

      const aboutContent = fs.readFileSync(path.join(clientRoot, 'pages/About.tsx'), 'utf8');
      expect(aboutContent).toContain('Explore Rounds');
      expect(aboutContent).toContain('/rounds');
      expect(aboutContent).not.toContain('Participant Sign In');
      expect(aboutContent).not.toContain('/login');

      const footerContent = fs.readFileSync(path.join(clientRoot, 'components/Footer.tsx'), 'utf8');
      expect(footerContent).not.toContain('/contact');
      expect(footerContent).not.toContain('mailto:support@codebreak.dev');

      const loginContent = fs.readFileSync(path.join(clientRoot, 'pages/Login.tsx'), 'utf8');
      expect(loginContent).toContain('Logout from Other Device');
      expect(loginContent).toContain('Security Confirmation');
      expect(loginContent).toContain('Cancel');
      expect(loginContent).toContain('Yes, Logout Other Device');
      expect(loginContent).toContain('/register');
      expect(loginContent).not.toContain('Forgot Password');

      const registerContent = fs.readFileSync(path.join(clientRoot, 'pages/Register.tsx'), 'utf8');
      expect(registerContent).toContain('/api/auth/register');

      const routerContent = fs.readFileSync(path.join(clientRoot, 'router/AppRouter.tsx'), 'utf8');
      expect(routerContent).toContain('/register');
      expect(routerContent).not.toContain('/contact');
      expect(routerContent).not.toContain('/forgot-password');
      expect(routerContent).not.toContain('/reset-password');
      expect(fs.existsSync(path.join(clientRoot, 'pages/ForgotPassword.tsx'))).toBe(false);
      expect(fs.existsSync(path.join(clientRoot, 'pages/ResetPassword.tsx'))).toBe(false);
    });

    it('registers a new public participant via /api/auth/register, blocks duplicates/weak passwords, and logs in cleanly', async () => {
      const regEmail = `public_reg_${Date.now()}@codebreak.dev`;
      const regPassword = 'RegPassword@123';

      // Weak password (<6 chars) rejected by validation
      const weakRes = await request(app).post('/api/auth/register').send({
        fullName: 'Test Weak',
        college: 'Test Inst',
        email: regEmail,
        phone: '+91 9876500001',
        password: '123',
        confirmPassword: '123',
      });
      expect(weakRes.status).toBe(400);

      // Valid public registration succeeds and hashes password
      const regRes = await request(app).post('/api/auth/register').send({
        fullName: 'Public Registrant',
        college: 'IIT Madras',
        email: regEmail,
        phone: '+91 9876500002',
        password: regPassword,
        confirmPassword: regPassword,
      });
      expect(regRes.status).toBe(201);
      expect(regRes.body.success).toBe(true);
      expect(regRes.body.data.token).toBeTruthy();
      expect(regRes.body.data.user.email).toBe(regEmail);

      const createdUserId = regRes.body.data.user.id as string;
      const regToken = regRes.body.data.token as string;

      try {
        // Duplicate email registration rejected
        const dupRes = await request(app).post('/api/auth/register').send({
          fullName: 'Duplicate User',
          college: 'IIT Madras',
          email: regEmail,
          phone: '+91 9876500003',
          password: regPassword,
          confirmPassword: regPassword,
        });
        expect(dupRes.status).toBe(400);
        expect(dupRes.body.code).toBe('EMAIL_ALREADY_EXISTS');

        // Logout & verify newly registered participant can log in via /api/auth/login
        const outRes = await request(app)
          .post('/api/auth/logout')
          .set('Authorization', `Bearer ${regToken}`);
        expect(outRes.status).toBe(200);

        const loginRes = await request(app).post('/api/auth/login').send({
          email: regEmail,
          password: regPassword,
        });
        expect(loginRes.status).toBe(200);
        expect(loginRes.body.data.user.email).toBe(regEmail);
      } finally {
        await prisma.userSession.deleteMany({ where: { userId: createdUserId } });
        await prisma.profile.deleteMany({ where: { userId: createdUserId } });
        await prisma.user.delete({ where: { id: createdUserId } }).catch(() => {});
      }
    });

    it('preserves multiline pasted code indentation during Round 2 autosave without leaking across questions', async () => {
      const loginRes = await request(app)
        .post('/api/auth/login')
        .send({ email: emailB, password: initialPassword });
      expect(loginRes.status).toBe(200);
      const token = loginRes.body.data.token as string;

      const multilinePastedCode = [
        'def solve(arr):',
        '    total = 0',
        '    for item in arr:',
        '        total += item',
        '    return total',
      ].join('\n');

      const saveQ1 = await request(app)
        .post(`/api/questions/${r2QuestionId}/save`)
        .set('Authorization', `Bearer ${token}`)
        .send({ code: multilinePastedCode, language: 'python' });
      expect(saveQ1.status).toBe(200);

      const roundLoad = await request(app)
        .get(`/api/rounds/${round2Id}`)
        .set('Authorization', `Bearer ${token}`);
      expect(roundLoad.status).toBe(200);

      const questions = roundLoad.body.data.round.questions as any[];
      const q1 = questions.find((q) => q.id === r2QuestionId);
      const q2 = questions.find((q) => q.id === r2Question2Id);
      expect(q1.savedState?.code).toBe(multilinePastedCode);
      expect(q2.savedState).toBeNull();
    });

    it('enables paste & context menu only inside authorized Round 2 and Round 3 code editors while keeping Round 1 and external copy/paste locked', () => {
      const codeEditorSrc = fs.readFileSync(path.join(clientRoot, 'components/CodeEditor.tsx'), 'utf8');
      const guardSrc = fs.readFileSync(path.join(clientRoot, 'components/AntiCheatGuard.tsx'), 'utf8');
      const round1Src = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round1.tsx'), 'utf8');
      const round2Src = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round2.tsx'), 'utf8');
      const round3Src = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round3.tsx'), 'utf8');

      expect(codeEditorSrc).toContain('allowPaste = false');
      expect(codeEditorSrc).toContain('data-allow-code-paste={allowPaste && !readOnly');
      expect(codeEditorSrc).toContain('contextmenu: Boolean(allowPaste && !readOnly)');

      expect(guardSrc).toContain('allowEditorPaste = false');
      expect(guardSrc).toContain("closest('[data-allow-code-paste=\"true\"]')");
      expect(guardSrc).toContain('TAB_SWITCH: 5');
      expect(guardSrc).toContain('FULLSCREEN_EXIT: 10');

      expect(round2Src).toContain('allowEditorPaste={true}');
      expect(round2Src).toContain('allowPaste={true}');

      expect(round3Src).toContain('allowEditorPaste={true}');
      expect(round3Src).toContain('allowPaste={true}');

      expect(round1Src).not.toContain('allowEditorPaste={true}');
      expect(round1Src).not.toContain('allowPaste={true}');
    });
  });
});
