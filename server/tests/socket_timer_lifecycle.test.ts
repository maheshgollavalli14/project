import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcryptjs';
import fs from 'fs';
import path from 'path';
import { io as ioClient, Socket } from 'socket.io-client';
import { app, server } from '../src/app.js';
import { prisma } from '../src/config/db.js';
import { TimerService } from '../src/services/timer.service.js';
import { Role, ContestStatus, RoundStatus, RoundType, QuestionType, Difficulty } from '@prisma/client';

function waitForEvent<T = any>(socket: Socket, event: string, timeoutMs = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(event, onData);
      reject(new Error(`Timed out waiting for socket event "${event}"`));
    }, timeoutMs);
    const onData = (payload: T) => {
      clearTimeout(t);
      resolve(payload);
    };
    socket.once(event, onData);
  });
}

describe('Socket.IO Timer Synchronization, Reconnect, Multi-Round & Logout Lifecycle', () => {
  const emailA = 'sock_lifecycle_a@codebreak.dev';
  const emailB = 'sock_lifecycle_b@codebreak.dev';
  const contestTitle = 'CODEBREAK SOCKET LIFECYCLE TEST';

  let port = 0;
  let contestId = '';
  let round1Id = '';
  let round2Id = '';
  let round3Id = '';
  let tokenA = '';
  let tokenB = '';

  beforeAll(async () => {
    const emails = [emailA, emailB];
    await prisma.violation.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.contest.deleteMany({ where: { title: contestTitle } });

    const passwordHash = await bcrypt.hash('Test@1234', 6);
    const [uA, uB] = await Promise.all([
      prisma.user.create({
        data: {
          email: emailA,
          passwordHash,
          role: Role.PARTICIPANT,
          profile: { create: { fullName: 'Socket User A', college: 'Lab A', phone: '+91 9111111101', participantId: 'CB-SL-A' } },
        },
      }),
      prisma.user.create({
        data: {
          email: emailB,
          passwordHash,
          role: Role.PARTICIPANT,
          profile: { create: { fullName: 'Socket User B', college: 'Lab B', phone: '+91 9111111102', participantId: 'CB-SL-B' } },
        },
      }),
    ]);

    const now = Date.now();
    const contest = await prisma.contest.create({
      data: {
        title: contestTitle,
        tagline: 'Socket Lifecycle Test',
        description: 'Tests timer sync across rounds and reconnects',
        status: ContestStatus.ACTIVE,
        registrationOpen: true,
        registrationFee: 0,
        qualificationCutoff: 10,
        rounds: {
          create: [
            {
              roundNumber: 1,
              title: 'SL Round 1',
              description: 'Socket Lifecycle Round 1',
              type: RoundType.MCQ_OUTPUT_CODING,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now - 60_000),
              endTime: new Date(now + 1800_000),
              durationMinutes: 30,
              questions: {
                create: {
                  orderNumber: 1,
                  title: 'SL Q1',
                  description: 'Pick A',
                  type: QuestionType.MCQ,
                  difficulty: Difficulty.EASY,
                  points: 10,
                  isPublished: true,
                  options: { create: { orderNumber: 1, text: 'A', isCorrect: true } },
                },
              },
            },
            {
              roundNumber: 2,
              title: 'SL Round 2',
              description: 'Socket Lifecycle Round 2',
              type: RoundType.DEBUGGING_JUMBLED,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now - 60_000),
              endTime: new Date(now + 2400_000),
              durationMinutes: 40,
            },
            {
              roundNumber: 3,
              title: 'SL Round 3',
              description: 'Socket Lifecycle Round 3',
              type: RoundType.FINAL_CODING,
              status: RoundStatus.ACTIVE,
              startTime: new Date(now - 60_000),
              endTime: new Date(now + 3600_000),
              durationMinutes: 60,
            },
          ],
        },
      },
      include: { rounds: { orderBy: { roundNumber: 'asc' } } },
    });

    contestId = contest.id;
    round1Id = contest.rounds[0].id;
    round2Id = contest.rounds[1].id;
    round3Id = contest.rounds[2].id;

    await prisma.score.createMany({
      data: [
        { userId: uA.id, contestId, roundId: round2Id, points: 50, solvedCount: 1, isQualified: true, rank: 1 },
        { userId: uB.id, contestId, roundId: round2Id, points: 40, solvedCount: 1, isQualified: true, rank: 2 },
      ],
    });

    await new Promise<void>((resolve) => {
      if (server.listening) {
        port = (server.address() as any).port;
        resolve();
      } else {
        server.listen(0, '127.0.0.1', () => {
          port = (server.address() as any).port;
          resolve();
        });
      }
    });
  });

  afterAll(async () => {
    const emails = [emailA, emailB];
    await prisma.violation.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.submission.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.savedCode.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.score.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.participantRoundProgress.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.userSession.deleteMany({ where: { user: { email: { in: emails } } } });
    await prisma.user.deleteMany({ where: { email: { in: emails } } });
    await prisma.contest.deleteMany({ where: { title: contestTitle } });
  });

  it('1. Connects multiple participants independently, joins contest room, and syncs server-authoritative timers', async () => {
    const [resA, resB] = await Promise.all([
      request(app).post('/api/auth/login').send({ email: emailA, password: 'Test@1234' }),
      request(app).post('/api/auth/login').send({ email: emailB, password: 'Test@1234' }),
    ]);
    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    tokenA = resA.body.data.token;
    tokenB = resB.body.data.token;

    const sockA = ioClient(`http://127.0.0.1:${port}`, { auth: { token: tokenA }, transports: ['websocket'], reconnection: false });
    const sockB = ioClient(`http://127.0.0.1:${port}`, { auth: { token: tokenB }, transports: ['websocket'], reconnection: false });

    const updatesA: any[] = [];
    const updatesB: any[] = [];
    sockA.on('contest:time-update', (p) => updatesA.push(p));
    sockB.on('contest:time-update', (p) => updatesB.push(p));

    await Promise.all([waitForEvent(sockA, 'connect'), waitForEvent(sockB, 'connect')]);
    sockA.emit('contest:join', { contestId });
    sockB.emit('contest:join', { contestId });

    await new Promise((r) => setTimeout(r, 350));
    expect(updatesA.some((u) => u.roundId === round1Id && u.remainingSeconds > 0)).toBe(true);
    expect(updatesB.some((u) => u.roundId === round1Id && u.remainingSeconds > 0)).toBe(true);

    // Server timer tick broadcasts to both independent participants in the contest room
    const nextTickA = waitForEvent(sockA, 'contest:time-update');
    const nextTickB = waitForEvent(sockB, 'contest:time-update');
    await TimerService.syncRoundStatuses({ emitTimeUpdate: true, force: true });
    const [tA, tB] = await Promise.all([nextTickA, nextTickB]);
    expect(typeof tA.remainingSeconds).toBe('number');
    expect(typeof tB.remainingSeconds).toBe('number');

    sockA.disconnect();
    sockB.disconnect();
  });

  it('2. Resyncs authoritative time on contest:sync-timer, across all three rounds, and after reconnect', async () => {
    const sock = ioClient(`http://127.0.0.1:${port}`, { auth: { token: tokenA }, transports: ['websocket'], reconnection: false });
    await waitForEvent(sock, 'connect');

    const collected: any[] = [];
    sock.on('contest:time-update', (p) => collected.push(p));

    // Request timer sync (mirrors round navigation sync without opening a second socket)
    sock.emit('contest:sync-timer');
    await new Promise((r) => setTimeout(r, 250));
    expect(collected.some((u) => u.roundId === round1Id)).toBe(true);
    expect(collected.some((u) => u.roundId === round2Id)).toBe(true);
    expect(collected.some((u) => u.roundId === round3Id)).toBe(true);

    // Simulate temporary disconnection + reconnection
    collected.length = 0;
    sock.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    sock.connect();
    await waitForEvent(sock, 'connect');
    sock.emit('contest:join', { contestId });
    await new Promise((r) => setTimeout(r, 250));

    expect(collected.some((u) => u.roundId === round1Id && u.remainingSeconds > 0)).toBe(true);
    sock.disconnect();
  });

  it('3. Rejects revoked socket reconnection immediately after participant logout', async () => {
    const out = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({});
    expect(out.status).toBe(200);

    const revokedSock = ioClient(`http://127.0.0.1:${port}`, {
      auth: { token: tokenA },
      transports: ['websocket'],
      reconnection: false,
    });

    const err = await waitForEvent<Error>(revokedSock, 'connect_error');
    expect(err.message).toBe('SESSION_INVALID');
    revokedSock.disconnect();
  });

  it('4. Frontend React lifecycle, authStore, and contest pages wire useContestSocket/getSocket cleanly', () => {
    const clientRoot = path.resolve(process.cwd(), '../client/src');
    const socketTs = fs.readFileSync(path.join(clientRoot, 'services/socket.ts'), 'utf8').replace(/\r\n/g, '\n');
    const authStoreTs = fs.readFileSync(path.join(clientRoot, 'stores/authStore.ts'), 'utf8').replace(/\r\n/g, '\n');
    const protectedTs = fs.readFileSync(path.join(clientRoot, 'components/ProtectedRoute.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const dashboardTs = fs.readFileSync(path.join(clientRoot, 'pages/Dashboard.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const r1Ts = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round1.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const r2Ts = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round2.tsx'), 'utf8').replace(/\r\n/g, '\n');
    const r3Ts = fs.readFileSync(path.join(clientRoot, 'pages/contest/Round3.tsx'), 'utf8').replace(/\r\n/g, '\n');

    expect(socketTs).toContain('export function getSocket(');
    expect(socketTs).toContain('export function useContestSocket(');
    expect(socketTs).toContain("socket.emit('contest:join'");
    expect(socketTs).toContain("socket.emit('contest:sync-timer')");
    expect(socketTs).toContain("socket.on(\n      'contest:time-update'");
    expect(socketTs).toContain('socket.removeAllListeners()');
    expect(socketTs).toContain('useEffect(');

    expect(authStoreTs).toContain('disconnectSocket()');
    expect(protectedTs).toContain('disconnectSocket()');
    expect(dashboardTs).toContain('useContestSocket(');
    expect(r1Ts).toContain('useContestSocket(');
    expect(r2Ts).toContain('useContestSocket(');
    expect(r3Ts).toContain('useContestSocket(');
  });
});
