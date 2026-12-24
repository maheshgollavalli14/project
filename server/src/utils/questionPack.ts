import type { Prisma } from '@prisma/client';
import { getRound1Templates, getRound2Templates, getRound3Templates } from './roundTemplates.js';

export const ROUND_CONFIGS = [
  {
    roundNumber: 1,
    title: 'Round 1: Jumbled Code & Debugging Arena',
    description: 'Identify logic bugs, restore scrambled algorithmic blocks, and satisfy strict edge constraints.',
    type: 'DEBUGGING_JUMBLED' as const,
    durationMinutes: 45,
  },
  {
    roundNumber: 2,
    title: 'Round 2: Algorithmic Optimization Arena',
    description:
      'Refactor working but inefficient starter programs to achieve target time and space efficiency across enabled languages.',
    type: 'OPTIMIZATION' as const,
    durationMinutes: 60,
  },
  {
    roundNumber: 3,
    title: 'Round 3: Grand Competitive Finale',
    description: 'Solve complex data structure & dynamic programming challenges against hidden test suites.',
    type: 'FINAL_CODING' as const,
    durationMinutes: 90,
  },
];

export function getRoundTemplates(roundNumber: number): any[] {
  if (roundNumber === 1) return getRound1Templates();
  if (roundNumber === 2) return getRound2Templates();
  if (roundNumber === 3) return getRound3Templates();
  return [];
}

export function questionFields(t: any, orderNumber: number) {
  return {
    orderNumber,
    title: t.title,
    description: t.description,
    type: t.type,
    difficulty: t.difficulty || 'MEDIUM',
    points: t.points || 10,
    timeLimitMs: t.timeLimitMs || 2000,
    memoryLimitMb: t.memoryLimitMb || 128,
    initialCode: t.initialCode || null,
    expectedOutput: t.expectedOutput || null,
    constraints: t.constraints || null,
    inputFormat: t.inputFormat || null,
    outputFormat: t.outputFormat || null,
    initialTimeComplexity: t.initialTimeComplexity || null,
    targetTimeComplexity: t.targetTimeComplexity || null,
    initialSpaceComplexity: t.initialSpaceComplexity || null,
    targetSpaceComplexity: t.targetSpaceComplexity || null,
    ...(t.starterCodes ? { starterCodes: t.starterCodes } : {}),
    ...(t.hints ? { hints: t.hints } : {}),
    ...(t.optimizationConfig ? { optimizationConfig: t.optimizationConfig } : {}),
    allowedLanguages: t.allowedLanguages || 'python,java,cpp',
  };
}

export function testCaseRows(t: any) {
  return (t.testCases || []).map((tc: any) => ({
    input: tc.input,
    expectedOutput: tc.expectedOutput,
    isPublic: tc.isPublic ?? true,
    weight: tc.weight ?? 1,
    inputSize: tc.inputSize ?? null,
    isPerformance: Boolean(tc.isPerformance),
  }));
}

/** Prisma payload for creating one built-in question with its options and tests */
export function questionCreateData(t: any, roundId: string, orderNumber: number): Prisma.QuestionUncheckedCreateInput {
  return {
    roundId,
    ...questionFields(t, orderNumber),
    options: t.options?.length
      ? {
          create: t.options.map((opt: any, idx: number) => ({
            text: opt.text,
            isCorrect: Boolean(opt.isCorrect),
            orderNumber: opt.orderNumber || idx + 1,
            explanation: opt.explanation || null,
          })),
        }
      : undefined,
    testCases: { create: testCaseRows(t) },
  } as Prisma.QuestionUncheckedCreateInput;
}
