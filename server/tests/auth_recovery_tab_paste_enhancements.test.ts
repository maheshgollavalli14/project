import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import request from 'supertest';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { Server as SocketIOServer } from 'socket.io';
import { io as SocketIOClient } from 'socket.io-client';
import { app } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { hashPassword, verifyPassword } from '../src/utils/passwordHash.js';
import { setMailTransportOverride, MailPayload } from '../src/utils/mailer.js';
import { registerSocketHandlers } from '../src/sockets/index.js';
import { FullscreenTimerService } from '../src/services/fullscreenTimer.service.js';
import { Role, QuestionType, RoundStatus, ContestStatus, ParticipantRoundStatus, RoundType } from '@prisma/client';

describe('CODEBREAK Enhancements: Device Transfer, UI Audit, Password Reset, 5s Tab Countdown, Scoped Paste', () => {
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

  let socketHttpServer: http.Server;
  let ioServer: SocketIOServer;
  let socketPort: number;

  const sentEmails: MailPayload[] = [];

  beforeAll(async () => {
    const testEmails = [emailA, emailB, emailTab];

    await prisma.passwordResetToken.deleteMany({ where: { user: { email: { in: testEmails } } } });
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
          create: {
            type: QuestionType.DEBUGGING,
            title: 'Sum Two Numbers',
            description: 'Fix sum function.',
            points: 20,
            orderNumber: 1,
            initialCode: 'print(0)',
          },
        },
      },
      include: { questions: true },
    });
    round2Id = r2.id;
    r2QuestionId = r2.questions[0].id;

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
    setMailTransportOverride(null);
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
    await prisma.passwordResetToken.deleteMany({ where: { user: { email: { in: testEmails } } } });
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

  describe('FEATURE 3 — Forgot Password & Token Reset Security', () => {
    it('fails explicitly with 503 EMAIL_SERVICE_UNAVAILABLE when no mail infrastructure is configured', async () => {
      setMailTransportOverride(null);
      const res = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: emailB });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('EMAIL_SERVICE_UNAVAILABLE');
    });

    it('issues SHA-256 single-use token when mailer is available, prevents email enumeration, resets password, and revokes sessions', async () => {
      sentEmails.length = 0;
      setMailTransportOverride({
        sendMail: async (payload) => {
          sentEmails.push(payload);
        },
      });

      // Login User B so there is an active session to revoke upon password reset
      const loginB = await request(app)
        .post('/api/auth/login')
        .send({ email: emailB, password: initialPassword });
      expect(loginB.status).toBe(200);
      const activeTokenB = loginB.body.data.token as string;

      // Non-existent email returns identical generic 200 message without sending email
      const missingRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: 'does_not_exist@codebreak.dev' });
      expect(missingRes.status).toBe(200);
      expect(sentEmails.length).toBe(0);

      // Registered email returns same generic message and dispatches link once
      const reqRes = await request(app)
        .post('/api/auth/forgot-password')
        .send({ email: emailB });
      expect(reqRes.status).toBe(200);
      expect(reqRes.body.message).toBe(missingRes.body.message);
      expect(sentEmails.length).toBe(1);

      const urlMatch = sentEmails[0].text.match(/reset-password\?token=([a-f0-9]+)/i);
      expect(urlMatch).not.toBeNull();
      const rawToken = urlMatch![1];

      // Token stored hashed in DB, never in plaintext
      const dbTokens = await prisma.passwordResetToken.findMany({ where: { userId: userBId } });
      expect(dbTokens.length).toBe(1);
      expect(dbTokens[0].tokenHash).not.toBe(rawToken);
      expect(dbTokens[0].usedAt).toBeNull();

      // Verify valid token vs bogus token
      const verifyOk = await request(app).get(`/api/auth/reset-password/verify?token=${rawToken}`);
      expect(verifyOk.status).toBe(200);
      expect(verifyOk.body.data.valid).toBe(true);

      const verifyBad = await request(app).get('/api/auth/reset-password/verify?token=invalid_token_00000000');
      expect(verifyBad.status).toBe(400);

      // Reset password
      const newPassword = 'UpdatedStrong@Password99';
      const resetRes = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: rawToken, newPassword, confirmPassword: newPassword });
      expect(resetRes.status).toBe(200);

      // Verify single-use: second attempt fails with 400
      const replayRes = await request(app)
        .post('/api/auth/reset-password')
        .send({ token: rawToken, newPassword: 'Another@Password88', confirmPassword: 'Another@Password88' });
      expect(replayRes.status).toBe(400);
      expect(replayRes.body.code).toBe('INVALID_OR_EXPIRED_RESET_TOKEN');

      // Previous active session was invalidated
      const meAfterReset = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${activeTokenB}`);
      expect(meAfterReset.status).toBe(401);

      // Old password rejected, new password accepted
      const updatedUser = await prisma.user.findUnique({ where: { id: userBId } });
      expect(await verifyPassword(initialPassword, updatedUser!.passwordHash)).toBe(false);
      expect(await verifyPassword(newPassword, updatedUser!.passwordHash)).toBe(true);

      const loginNew = await request(app)
        .post('/api/auth/login')
        .send({ email: emailB, password: newPassword });
      expect(loginNew.status).toBe(200);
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

  describe('FEATURES 2 & 5 — UI Navigation Removal & Round 2/3 Code-Editor Paste Scope', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');

    it('removes registration CTAs and contact links from public UI and login pages while keeping login & forgot password', () => {
      const filesToInspect = [
        'components/Navbar.tsx',
        'components/Footer.tsx',
        'pages/Home.tsx',
        'pages/About.tsx',
        'pages/Rules.tsx',
        'pages/Login.tsx',
      ];

      for (const rel of filesToInspect) {
        const content = fs.readFileSync(path.join(clientRoot, rel), 'utf8');
        expect(content).not.toContain('/register');
        expect(content).not.toContain('/contact');
        expect(content).not.toContain('mailto:support@codebreak.dev');
      }

      const loginContent = fs.readFileSync(path.join(clientRoot, 'pages/Login.tsx'), 'utf8');
      expect(loginContent).toContain('Logout from Other Device');
      expect(loginContent).toContain('Security Confirmation');
      expect(loginContent).toContain('Yes, Logout Other Device');
      expect(loginContent).toContain('/forgot-password');

      const routerContent = fs.readFileSync(path.join(clientRoot, 'router/AppRouter.tsx'), 'utf8');
      expect(routerContent).not.toContain('/contact');
      expect(routerContent).toContain('/forgot-password');
      expect(routerContent).toContain('/reset-password');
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
