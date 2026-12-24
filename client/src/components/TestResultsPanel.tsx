import React, { useState } from 'react';
import { CheckCircle2, XCircle, AlertTriangle, Clock, Cpu, ChevronDown, ChevronRight } from 'lucide-react';

export interface VisibleTestCaseResult {
  testCaseId?: string;
  isPublic?: boolean;
  passed: boolean;
  input?: string;
  expectedOutput?: string;
  actualOutput?: string;
  runtimeMs?: number;
  memoryKb?: number;
  status?: string;
  errorMessage?: string;
}

export interface RunResultsData {
  overallStatus?: string;
  passedTests?: number;
  totalTests?: number;
  runtimeMs?: number;
  compilationTimeMs?: number;
  compilerError?: string;
  error?: string;
  errorOutput?: string;
  testResults?: VisibleTestCaseResult[];
}

interface TestResultsPanelProps {
  results: RunResultsData;
  title?: string;
  hideHeader?: boolean;
}

function resolveDisplayStatus(t: VisibleTestCaseResult): {
  label: string;
  badgeClass: string;
  cardClass: string;
} {
  const err = (t.errorMessage || t.actualOutput || '').toLowerCase();
  const status = t.status || (t.passed ? 'ACCEPTED' : 'WRONG_ANSWER');

  if (t.passed || status === 'ACCEPTED') {
    return {
      label: 'PASSED',
      badgeClass: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      cardClass: 'bg-emerald-950/20 border-emerald-500/30',
    };
  }
  if (status === 'COMPILATION_ERROR') {
    return {
      label: 'COMPILATION ERROR',
      badgeClass: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
      cardClass: 'bg-amber-950/20 border-amber-500/30',
    };
  }
  if (status === 'TIME_LIMIT_EXCEEDED') {
    return {
      label: 'TIME LIMIT EXCEEDED',
      badgeClass: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
      cardClass: 'bg-orange-950/20 border-orange-500/30',
    };
  }
  if (err.includes('memory limit exceeded')) {
    return {
      label: 'MEMORY LIMIT EXCEEDED',
      badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
      cardClass: 'bg-rose-950/25 border-rose-500/35',
    };
  }
  if (status === 'RUNTIME_ERROR') {
    return {
      label: 'RUNTIME ERROR',
      badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
      cardClass: 'bg-rose-950/25 border-rose-500/35',
    };
  }
  return {
    label: 'WRONG ANSWER',
    badgeClass: 'bg-rose-500/20 text-rose-300 border-rose-500/40',
    cardClass: 'bg-rose-950/20 border-rose-500/30',
  };
}

export const TestResultsPanel: React.FC<TestResultsPanelProps> = ({
  results,
  title = 'Sample Test Results',
  hideHeader = false,
}) => {
  const visibleCases = (results.testResults || []).filter((t) => t.isPublic !== false);
  const [collapsedMap, setCollapsedMap] = useState<Record<number, boolean>>({});

  const toggleCase = (idx: number) => {
    setCollapsedMap((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  return (
    <div className="space-y-3">
      {/* Header & Timing Summary */}
      {!hideHeader && (
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2.5">
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-purple-300">
              {title}
            </span>
            {typeof results.passedTests === 'number' && typeof results.totalTests === 'number' && (
              <span
                className={`px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold border ${
                  results.passedTests === results.totalTests && results.totalTests > 0
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                    : 'bg-slate-800/80 text-slate-300 border-purple-500/20'
                }`}
              >
                {results.passedTests} / {results.totalTests} Passed
              </span>
            )}
          </div>

          {(typeof results.compilationTimeMs === 'number' || typeof results.runtimeMs === 'number') && (
            <div className="flex items-center gap-3 text-[11px] font-mono text-slate-400">
              {typeof results.compilationTimeMs === 'number' && results.compilationTimeMs > 0 && (
                <span>
                  Compilation Time:{' '}
                  <span className="text-slate-200">{results.compilationTimeMs}ms</span>
                </span>
              )}
              {typeof results.runtimeMs === 'number' && results.overallStatus !== 'COMPILATION_ERROR' && (
                <span>
                  Execution Time:{' '}
                  <span className="text-slate-200">{results.runtimeMs}ms</span>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Top-level Compilation or Execution Error */}
      {(results.compilerError || results.errorOutput || results.error) && (
        <pre className="p-3 rounded-xl bg-rose-950/40 border border-rose-500/40 text-rose-200 text-xs font-mono whitespace-pre-wrap break-words overflow-auto max-h-56">
          {results.compilerError || results.errorOutput || results.error}
        </pre>
      )}

      {/* Expandable Visible Test Case Comparison Cards */}
      <div className="space-y-2.5">
        {visibleCases.map((t, i) => {
          const isCollapsed = Boolean(collapsedMap[i]);
          const meta = resolveDisplayStatus(t);
          const hasExpected = t.expectedOutput !== undefined;
          const hasResult = t.actualOutput !== undefined;

          return (
            <div key={t.testCaseId || i} className={`rounded-xl border transition-colors ${meta.cardClass}`}>
              {/* Test Case Header */}
              <button
                type="button"
                onClick={() => toggleCase(i)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left text-xs font-mono cursor-pointer"
              >
                <div className="flex items-center gap-2 min-w-0">
                  {isCollapsed ? (
                    <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  )}
                  {t.passed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                  ) : meta.label === 'TIME LIMIT EXCEEDED' ? (
                    <Clock className="w-3.5 h-3.5 text-orange-400 shrink-0" />
                  ) : meta.label === 'MEMORY LIMIT EXCEEDED' ? (
                    <Cpu className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  ) : meta.label === 'COMPILATION ERROR' ? (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0" />
                  )}
                  <span className="font-bold text-slate-100">Test Case #{i + 1}</span>
                  <span className={`px-2 py-0.5 rounded text-[10px] font-bold border ${meta.badgeClass}`}>
                    {meta.label}
                  </span>
                </div>

                {typeof t.runtimeMs === 'number' && (
                  <span className="text-[11px] text-slate-400 shrink-0">
                    {t.status === 'COMPILATION_ERROR' ? 'Compile Error' : `${t.runtimeMs} ms`}
                  </span>
                )}
              </button>

              {/* Expanded Body */}
              {!isCollapsed && (
                <div className="px-3.5 pb-3.5 pt-1 space-y-2.5 border-t border-white/5">
                  {t.input !== undefined && (
                    <div className="space-y-1">
                      <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-slate-400">
                        Input
                      </div>
                      <pre className="p-2.5 rounded-lg bg-[#080916] border border-purple-500/15 text-slate-200 text-xs font-mono whitespace-pre-wrap break-words overflow-auto max-h-40">
                        {t.input === '' ? '(empty)' : t.input}
                      </pre>
                    </div>
                  )}

                  {/* Two Separate Side-by-Side Output Panels */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <div className="space-y-1">
                      <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-emerald-300/90">
                        Expected Output
                      </div>
                      <pre
                        data-testid={`expected-output-${i}`}
                        className="p-2.5 rounded-lg bg-[#080916] border border-emerald-500/20 text-emerald-200 text-xs font-mono whitespace-pre-wrap break-words overflow-auto max-h-56 min-h-[2.5rem]"
                      >
                        {hasExpected ? (t.expectedOutput === '' ? '(empty)' : t.expectedOutput) : '(not provided)'}
                      </pre>
                    </div>

                    <div className="space-y-1">
                      <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-purple-300">
                        Result from Your Code
                      </div>
                      <pre
                        data-testid={`code-result-${i}`}
                        className={`p-2.5 rounded-lg bg-[#080916] border text-xs font-mono whitespace-pre-wrap break-words overflow-auto max-h-56 min-h-[2.5rem] ${
                          t.passed
                            ? 'border-emerald-500/20 text-emerald-200'
                            : 'border-rose-500/25 text-rose-200'
                        }`}
                      >
                        {hasResult ? (t.actualOutput === '' ? '(empty)' : t.actualOutput) : '(empty)'}
                      </pre>
                    </div>
                  </div>

                  {t.errorMessage && t.errorMessage !== t.actualOutput && (
                    <div className="space-y-1">
                      <div className="text-[10px] font-mono font-bold uppercase tracking-wider text-rose-300">
                        Error Details
                      </div>
                      <pre className="p-2.5 rounded-lg bg-rose-950/40 border border-rose-500/30 text-rose-200 text-xs font-mono whitespace-pre-wrap break-words overflow-auto max-h-40">
                        {t.errorMessage}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
