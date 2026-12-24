import { SubmissionStatus } from '@prisma/client';
import { ExecutionResult, TestCaseInput } from './execution/isolatedRunner.js';
import {
  normalizeLanguage,
  OptimizationEvaluationConfig,
  SupportedOptimizationLanguage,
} from '../utils/optimizationLanguages.js';

interface LanguagePerformanceProfile {
  /** Base runtime startup/JIT overhead subtracted before compute scaling comparison */
  startupOffsetMs: number;
  /** Relative compute slowdown factor vs compiled C/C++ */
  computeMultiplier: number;
}

const LANGUAGE_PROFILES: Record<SupportedOptimizationLanguage, LanguagePerformanceProfile> = {
  c: { startupOffsetMs: 3, computeMultiplier: 1.0 },
  cpp: { startupOffsetMs: 3, computeMultiplier: 1.0 },
  java: { startupOffsetMs: 35, computeMultiplier: 1.8 },
  python: { startupOffsetMs: 18, computeMultiplier: 4.5 },
};

export interface OptimizationEvaluationInput {
  execution: ExecutionResult;
  testCases: TestCaseInput[];
  inputSizes?: Map<string, number | null>;
  language: string;
  maxPoints: number;
  timeLimitMs: number;
  memoryLimitMb: number;
  totalHintPenalty: number;
  unlockedHintsCount: number;
  optimizationConfig?: OptimizationEvaluationConfig | null;
  initialTimeComplexity?: string | null;
  targetTimeComplexity?: string | null;
}

export type OptimizationStatus =
  | 'OPTIMIZATION_SUCCESSFUL'
  | 'OPTIMIZATION_NOT_SATISFIED'
  | 'INCORRECT_OUTPUT'
  | 'COMPILATION_ERROR'
  | 'RUNTIME_ERROR'
  | 'TIME_LIMIT_EXCEEDED';

export interface OptimizationEvaluationOutput {
  status: SubmissionStatus;
  optimizationStatus: OptimizationStatus;
  optimizationSatisfied: boolean;
  optimizationMessage: string;
  finalScore: number;
  rawScoreBeforeHints: number;
  hintPenaltyApplied: number;
  metadata: Record<string, any>;
}

/**
 * Infers an approximate input size metric if explicit inputSize wasn't annotated on a TestCase,
 * prioritizing explicit numeric N -> leading integer token -> line count / byte size.
 */
function inferInputSize(tc: TestCaseInput, explicitSize?: number | null): number {
  if (typeof explicitSize === 'number' && Number.isFinite(explicitSize) && explicitSize > 0) {
    return explicitSize;
  }
  const trimmed = (tc.input || '').trim();
  if (!trimmed) return 1;
  const firstToken = Number(trimmed.split(/\s+/)[0]);
  if (Number.isFinite(firstToken) && firstToken > 1 && firstToken <= 10_000_000) {
    return firstToken;
  }
  return Math.max(1, trimmed.length);
}

export class OptimizationEvaluatorService {
  /**
   * Computes server-authoritative optimization score combining:
   * 1. Functional correctness across all public & hidden test cases (unrewarded if wrong!)
   * 2. Language-fair multi-input runtime & scaling efficiency when ALL test cases pass
   * 3. Hint penalty deduction strictly clamped to [0, maxPoints]
   */
  static evaluate(input: OptimizationEvaluationInput): OptimizationEvaluationOutput {
    const {
      execution,
      testCases,
      inputSizes,
      language,
      maxPoints,
      timeLimitMs,
      memoryLimitMb,
      totalHintPenalty,
      unlockedHintsCount,
      optimizationConfig,
      initialTimeComplexity,
      targetTimeComplexity,
    } = input;

    const normLang: SupportedOptimizationLanguage = normalizeLanguage(language) || 'python';
    const profile = LANGUAGE_PROFILES[normLang];
    const totalTests = execution.totalTests;
    const passedTests = execution.passedTests;

    const rawRatio = optimizationConfig?.correctnessWeight;
    const correctnessRatio =
      typeof rawRatio === 'number' && rawRatio > 0 && rawRatio <= 1 ? rawRatio : 0.6;
    const correctnessPool = Math.round(maxPoints * correctnessRatio);
    const efficiencyPool = Math.max(0, maxPoints - correctnessPool);

    const safePenalty = Math.max(0, Math.round(totalHintPenalty || 0));

    // Zero tests or any non-ACCEPTED overall status -> optimization NOT satisfied
    if (totalTests === 0 || passedTests === 0 || execution.overallStatus !== 'ACCEPTED') {
      const publicResults = execution.testResults.filter((t) => t.isPublic);
      const allPublicPassed =
        publicResults.length > 0 && publicResults.every((t) => t.passed);

      let optimizationStatus: OptimizationStatus = 'INCORRECT_OUTPUT';
      let optimizationMessage = 'Incorrect output. Fix functional correctness before optimizing.';

      if (execution.overallStatus === 'COMPILATION_ERROR') {
        optimizationStatus = 'COMPILATION_ERROR';
        optimizationMessage = execution.compilerError || 'Compilation failed.';
      } else if (execution.overallStatus === 'RUNTIME_ERROR') {
        optimizationStatus = 'RUNTIME_ERROR';
        optimizationMessage = 'Runtime error occurred during execution.';
      } else if (execution.overallStatus === 'TIME_LIMIT_EXCEEDED' && allPublicPassed) {
        // Passed small public cases but timed out on large hidden performance benchmark
        optimizationStatus = 'OPTIMIZATION_NOT_SATISFIED';
        optimizationMessage =
          'Correct output, but optimization requirements not satisfied. Improve your algorithm to achieve O(N) time complexity.';
      } else if (execution.overallStatus === 'TIME_LIMIT_EXCEEDED') {
        optimizationStatus = 'TIME_LIMIT_EXCEEDED';
        optimizationMessage = 'Time Limit Exceeded before completing sample test cases.';
      }

      // Partial correctness ONLY if some tests passed; NEVER award efficiency bonus to non-ACCEPTED code
      const partialCorrectness =
        totalTests > 0 && passedTests > 0 && optimizationStatus !== 'OPTIMIZATION_NOT_SATISFIED'
          ? Math.round((execution.totalScore > 0 ? execution.score / execution.totalScore : passedTests / totalTests) * correctnessPool)
          : 0;
      const finalScore = Math.max(0, Math.min(maxPoints, partialCorrectness - safePenalty));

      return {
        status: execution.overallStatus,
        optimizationStatus,
        optimizationSatisfied: false,
        optimizationMessage,
        finalScore,
        rawScoreBeforeHints: partialCorrectness,
        hintPenaltyApplied: safePenalty,
        metadata: {
          mode: 'OPTIMIZATION',
          language: normLang,
          optimizationStatus,
          optimizationSatisfied: false,
          optimizationMessage,
          passedTests,
          totalTests,
          correctnessScore: partialCorrectness,
          efficiencyScore: 0,
          efficiencyTier:
            optimizationStatus === 'OPTIMIZATION_NOT_SATISFIED'
              ? 'SUBOPTIMAL_TLE'
              : 'INCORRECT_NO_EFFICIENCY_BONUS',
          rawScoreBeforeHints: partialCorrectness,
          totalHintPenalty: safePenalty,
          unlockedHintsCount,
          finalScore,
          maxScore: maxPoints,
          maxRuntimeMs: execution.runtimeMs,
          peakMemoryKb: execution.memoryKb,
          memoryLimitMb,
          initialTimeComplexity: initialTimeComplexity || null,
          targetTimeComplexity: targetTimeComplexity || null,
        },
      };
    }

    // ALL test cases PASSED -> compute normalized multi-input efficiency score
    const correctnessScore = correctnessPool;

    const samples = execution.testResults.map((tr) => {
      const tc = testCases.find((c) => c.id === tr.testCaseId);
      const explicitSize = inputSizes?.get(tr.testCaseId) ?? null;
      const size = tc ? inferInputSize(tc, explicitSize) : 1;
      const normalizedComputeMs =
        Math.max(1, tr.runtimeMs - profile.startupOffsetMs) / profile.computeMultiplier;
      return {
        size,
        runtimeMs: tr.runtimeMs,
        normalizedComputeMs: Number(normalizedComputeMs.toFixed(2)),
      };
    });

    samples.sort((a, b) => a.size - b.size);

    const maxNormMs = Math.max(...samples.map((s) => s.normalizedComputeMs), 1);
    const maxRawMs = execution.runtimeMs;
    const avgRawMs = Math.round(
      execution.testResults.reduce((acc, r) => acc + r.runtimeMs, 0) /
        Math.max(1, execution.testResults.length)
    );

    // Language-fair compute budget (derived from question timeLimitMs or admin targetRuntimeMs)
    const effectiveMaxComputeBudget = Math.max(
      15,
      (optimizationConfig?.targetRuntimeMs || Math.max(250, timeLimitMs * 0.45)) /
        profile.computeMultiplier
    );

    let efficiencyFraction = 1.0;
    let efficiencyTier = 'OPTIMAL';
    let growthRatio: number | null = null;
    let sizeRatio: number | null = null;

    if (samples.length >= 2 && samples[samples.length - 1].size > samples[0].size * 1.5) {
      const smallest = samples[0];
      const largest = samples[samples.length - 1];
      sizeRatio = Number((largest.size / Math.max(1, smallest.size)).toFixed(2));
      growthRatio = Number(
        (largest.normalizedComputeMs / Math.max(1, smallest.normalizedComputeMs)).toFixed(2)
      );

      const budgetRatio = maxNormMs / effectiveMaxComputeBudget;

      // Penalize when normalized large-input runtime consumes heavy share or exhibits super-linear growth
      const superLinearSlowdown =
        sizeRatio >= 50 &&
        growthRatio > Math.max(25, sizeRatio * 3) &&
        largest.normalizedComputeMs > 30;

      if (superLinearSlowdown || budgetRatio > 1.6) {
        efficiencyFraction = 0;
        efficiencyTier = 'SUBOPTIMAL';
      } else if (budgetRatio <= 0.65 || largest.runtimeMs <= profile.startupOffsetMs + 80) {
        efficiencyFraction = 1.0;
        efficiencyTier = 'OPTIMAL';
      } else if (budgetRatio <= 1.05 && growthRatio <= Math.max(10, sizeRatio * 3)) {
        efficiencyFraction = 0.85;
        efficiencyTier = 'GOOD';
      } else {
        efficiencyFraction = 0.65;
        efficiencyTier = 'ACCEPTABLE';
      }
    } else {
      // Single-tier fallback: check headroom against calibrated budget
      const budgetRatio = maxNormMs / effectiveMaxComputeBudget;
      if (budgetRatio > 1.6) {
        efficiencyFraction = 0;
        efficiencyTier = 'SUBOPTIMAL';
      } else if (budgetRatio <= 0.85 || maxRawMs <= profile.startupOffsetMs + 80) {
        efficiencyFraction = 1.0;
        efficiencyTier = 'OPTIMAL';
      } else if (budgetRatio <= 1.4) {
        efficiencyFraction = 0.75;
        efficiencyTier = 'GOOD';
      } else {
        efficiencyFraction = 0.5;
        efficiencyTier = 'ACCEPTABLE';
      }
    }

    const optimizationSatisfied = efficiencyTier !== 'SUBOPTIMAL';
    const optimizationStatus: OptimizationStatus = optimizationSatisfied
      ? 'OPTIMIZATION_SUCCESSFUL'
      : 'OPTIMIZATION_NOT_SATISFIED';
    const optimizationMessage = optimizationSatisfied
      ? 'Optimization Successful! Your solution meets the required O(N) complexity.'
      : 'Correct output, but optimization requirements not satisfied. Improve your algorithm to achieve O(N) time complexity.';

    // Penalize excessive memory (> 90% of configured limit) slightly within efficiency score
    const memLimitKb = memoryLimitMb * 1024;
    if (optimizationSatisfied && execution.memoryKb > memLimitKb * 0.9) {
      efficiencyFraction = Math.max(0.25, efficiencyFraction - 0.15);
    }

    // Correct-but-unoptimized solutions must NOT receive optimization points or pass
    const efficiencyScore = optimizationSatisfied ? Math.round(efficiencyPool * efficiencyFraction) : 0;
    const rawScoreBeforeHints = optimizationSatisfied
      ? Math.min(maxPoints, correctnessScore + efficiencyScore)
      : 0;
    const finalScore = optimizationSatisfied
      ? Math.max(0, Math.min(maxPoints, rawScoreBeforeHints - safePenalty))
      : 0;

    return {
      status: optimizationSatisfied ? 'ACCEPTED' : 'TIME_LIMIT_EXCEEDED',
      optimizationStatus,
      optimizationSatisfied,
      optimizationMessage,
      finalScore,
      rawScoreBeforeHints,
      hintPenaltyApplied: safePenalty,
      metadata: {
        mode: 'OPTIMIZATION',
        language: normLang,
        optimizationStatus,
        optimizationSatisfied,
        optimizationMessage,
        passedTests,
        totalTests,
        correctnessScore: optimizationSatisfied ? correctnessScore : 0,
        efficiencyScore,
        efficiencyTier,
        rawScoreBeforeHints,
        totalHintPenalty: safePenalty,
        unlockedHintsCount,
        finalScore,
        maxScore: maxPoints,
        maxRuntimeMs: maxRawMs,
        avgRuntimeMs: avgRawMs,
        peakMemoryKb: execution.memoryKb,
        memoryLimitMb,
        sizeRatio,
        growthRatio,
        initialTimeComplexity: initialTimeComplexity || null,
        targetTimeComplexity: targetTimeComplexity || null,
        multiSizeSamples: samples,
      },
    };
  }
}
