/**
 * npm run prisma:seed  - DEVELOPMENT ONLY. Erases the database and adds demo accounts.
 * For the real event use `npm run setup`, which erases nothing.
 */
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import { getRoundTemplates, questionCreateData, ROUND_CONFIGS } from '../src/utils/questionPack.js';

const prisma = new PrismaClient();

const DEMO = [
  ['alex.chen@mit.edu', 'Alex Chen', 'Massachusetts Institute of Technology'],
  ['priya.sharma@iitd.ac.in', 'Priya Sharma', 'IIT Delhi'],
  ['marcus.vance@stanford.edu', 'Marcus Vance', 'Stanford University'],
  ['rohan.gupta@nitt.edu', 'Rohan Gupta', 'NIT Trichy'],
  ['ananya.deshmukh@nitt.edu', 'Ananya Deshmukh', 'NIT Trichy'],
  ['dev.kapoor@pilani.bits-pilani.ac.in', 'Dev Kapoor', 'BITS Pilani'],
];

async function main() {
  const isLocal = /@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL || '');
  if (process.env.NODE_ENV === 'production' || !isLocal) {
    throw new Error('This seed ERASES all data, so it only runs on a local development database. Use "npm run setup".');
  }

  await prisma.auditLog.deleteMany();
  await prisma.contest.deleteMany();
  await prisma.user.deleteMany();
  await prisma.contestSetting.deleteMany();

  await prisma.user.create({
    data: {
      email: 'admin@codebreak.dev',
      passwordHash: await bcrypt.hash('Admin@CodeBreak2026', 10),
      role: 'ADMIN',
      profile: {
        create: { fullName: 'Demo Director', college: 'Organising Committee', phone: '-', participantId: 'CB-ADM-001' },
      },
    },
  });
  const passwordHash = await bcrypt.hash('Password@123', 10);
  for (const [i, [email, fullName, college]] of DEMO.entries()) {
    await prisma.user.create({
      data: {
        email,
        passwordHash,
        profile: { create: { fullName, college, phone: '9000000000', participantId: `CB-DEMO-${i + 1}` } },
      },
    });
  }

  const now = Date.now();
  const contest = await prisma.contest.create({
    data: {
      description: 'Three-round programming contest: debugging, optimization and a grand finale.',
      status: 'ACTIVE',
      registrationFee: 0,
    },
  });
  for (const [i, config] of ROUND_CONFIGS.entries()) {
    const start = now + i * 120 * 60_000;
    const round = await prisma.contestRound.create({
      data: {
        contestId: contest.id,
        ...config,
        startTime: new Date(start),
        endTime: new Date(start + config.durationMinutes * 60_000),
        status: i === 0 ? 'ACTIVE' : 'UPCOMING',
      },
    });
    for (const [q, t] of getRoundTemplates(config.roundNumber).entries()) {
      await prisma.question.create({ data: questionCreateData(t, round.id, q + 1) });
    }
  }

  console.log('Demo database ready (development only).');
  console.log('Admin: admin@codebreak.dev / Admin@CodeBreak2026');
  console.log('Participants: alex.chen@mit.edu and others / Password@123');
}

main()
  .catch((e) => {
    console.error('Seed error:', e.message || e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
