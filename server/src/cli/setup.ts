/**
 * npm run setup  - prepares a real event database. Safe to run again at any time.
 *
 *  1. Creates or updates the admin account from ADMIN_EMAIL and ADMIN_PASSWORD
 *  2. Switches off the demo accounts whose passwords were published in the old README
 *  3. Creates the contest and three rounds if they are missing
 *  4. Creates or CORRECTS the built-in questions, and hides the old pre-solved samples
 *
 * It never deletes participants, submissions or questions you wrote yourself.
 */
import { prisma } from '../config/db.js';
import { env } from '../config/env.js';
import { hashPassword } from '../utils/passwordHash.js';
import { getRoundTemplates, questionCreateData, questionFields, ROUND_CONFIGS, testCaseRows } from '../utils/questionPack.js';

const OLD_DEFAULT_PASSWORD = 'Admin@CodeBreak2026';
const DEMO_EMAILS = [
  'alex.chen@mit.edu',
  'priya.sharma@iitd.ac.in',
  'marcus.vance@stanford.edu',
  'rohan.gupta@nitt.edu',
  'ananya.deshmukh@nitt.edu',
  'dev.kapoor@pilani.bits-pilani.ac.in',
];
/** Samples from the old seed file whose starter code was already the answer */
const RETIRED_TITLES = [
  'Fix The Binary Search',
  'Unscramble: Almost Palindrome',
  'Target Pair Count Optimization',
  'Maximum Subarray Circular Harmony',
  'Quantum Gateway Matrix Length',
];

async function setupAdmin() {
  const password = env.ADMIN_PASSWORD || '';
  if (password.length < 12 || password === OLD_DEFAULT_PASSWORD) {
    throw new Error('Set ADMIN_PASSWORD to a new password of at least 12 characters, then run setup again.');
  }
  const email = env.ADMIN_EMAIL.toLowerCase();
  const passwordHash = await hashPassword(password, 12);
  const admin = await prisma.user.upsert({
    where: { email },
    update: { passwordHash, role: 'ADMIN', isActive: true },
    create: {
      email,
      passwordHash,
      role: 'ADMIN',
      profile: {
        create: {
          fullName: env.ADMIN_NAME,
          college: 'Organising Committee',
          phone: '-',
          participantId: `CB-ADM-${Date.now().toString(36).toUpperCase()}`,
        },
      },
    },
  });
  const demo = await prisma.user.findMany({ where: { email: { in: DEMO_EMAILS } }, select: { id: true } });
  const demoIds = demo.map((u) => u.id);
  await prisma.user.updateMany({ where: { id: { in: demoIds } }, data: { isActive: false } });
  await prisma.userSession.updateMany({
    where: { userId: { in: [admin.id, ...demoIds] }, isActive: true },
    data: { isActive: false, revokedAt: new Date() },
  });
  console.log(`Admin ready: ${email}`);
  console.log(`Demo accounts switched off: ${demoIds.length}`);

  const otherAdmins = await prisma.user.findMany({
    where: { role: 'ADMIN', isActive: true, id: { not: admin.id } },
    select: { email: true },
  });
  if (otherAdmins.length > 0) {
    console.warn(`WARNING: other active admin accounts exist, check them: ${otherAdmins.map((a) => a.email).join(', ')}`);
  }
}

async function setupQuestions() {
  const contest =
    (await prisma.contest.findFirst({ orderBy: { createdAt: 'asc' } })) ||
    (await prisma.contest.create({
      data: {
        title: 'CODEBREAK 2026',
        description: 'Three-round programming contest: debugging, optimization and a grand finale.',
        status: 'ACTIVE',
        registrationOpen: true,
        registrationFee: 0,
      },
    }));

  let created = 0;
  let updated = 0;
  for (const config of ROUND_CONFIGS) {
    const round = await prisma.contestRound.upsert({
      where: { contestId_roundNumber: { contestId: contest.id, roundNumber: config.roundNumber } },
      update: {},
      create: { contestId: contest.id, ...config },
    });
    const templates = getRoundTemplates(config.roundNumber);
    for (let i = 0; i < templates.length; i++) {
      const t = templates[i];
      const existing = await prisma.question.findFirst({ where: { roundId: round.id, title: t.title } });
      if (!existing) {
        await prisma.question.create({ data: questionCreateData(t, round.id, i + 1) });
        created++;
        continue;
      }
      await prisma.$transaction([
        prisma.question.update({ where: { id: existing.id }, data: questionFields(t, i + 1) as any }),
        prisma.testCase.deleteMany({ where: { questionId: existing.id } }),
        prisma.testCase.createMany({ data: testCaseRows(t).map((tc: any) => ({ ...tc, questionId: existing.id })) }),
      ]);
      updated++;
    }
  }
  const retired = await prisma.question.updateMany({
    where: { title: { in: RETIRED_TITLES }, isPublished: true },
    data: { isPublished: false },
  });
  console.log(`Questions created: ${created}, corrected: ${updated}, old samples hidden: ${retired.count}`);
}

async function main() {
  await setupAdmin();
  await setupQuestions();
  console.log('Setup complete.');
}

main()
  .catch((err) => {
    console.error(`Setup failed: ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit(process.exitCode || 0);
  });
