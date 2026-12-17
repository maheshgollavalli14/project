import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IsolatedRunner } from '../services/execution/isolatedRunner.js';
import { logger } from './logger.js';

export interface CompilerCheckResult {
  available: boolean;
  version: string | null;
  error?: string;
}

export function checkCompilerVersions(): Record<string, CompilerCheckResult> {
  const checks = [
    { key: 'python3', cmd: 'python3', args: ['--version'] },
    { key: 'python', cmd: 'python', args: ['--version'] },
    { key: 'g++', cmd: 'g++', args: ['--version'] },
    { key: 'gcc', cmd: 'gcc', args: ['--version'] },
    { key: 'javac', cmd: 'javac', args: ['-version'] },
    { key: 'java', cmd: 'java', args: ['-version'] },
  ];

  const results: Record<string, CompilerCheckResult> = {};

  for (const c of checks) {
    const res = spawnSync(c.cmd, c.args, {
      encoding: 'utf8',
      timeout: 3000,
      shell: false,
    });
    if (res.error) {
      results[c.key] = {
        available: false,
        version: null,
        error: (res.error as NodeJS.ErrnoException).code || res.error.message,
      };
    } else if (res.status === 0) {
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
      results[c.key] = {
        available: true,
        version: combined.split(/\r?\n/)[0] || 'available',
      };
    } else {
      const errMsg = `${res.stderr || ''}\n${res.stdout || ''}`.trim().split(/\r?\n/)[0];
      results[c.key] = {
        available: false,
        version: null,
        error: `exit ${res.status}: ${errMsg}`,
      };
    }
  }

  return results;
}

export async function runStagingExecutionVerification() {
  const startMs = Date.now();
  const compilerVersions = checkCompilerVersions();
  const resolvedPython = IsolatedRunner.resolvePythonCommand();

  const memBefore = process.memoryUsage();
  const runnerDir = path.join(os.tmpdir(), 'codebreak_runner');

  const pythonHello = await IsolatedRunner.executeCode(
    'python',
    'print("Hello from Python")',
    [{ id: 'py-hello', input: '', expectedOutput: 'Hello from Python', isPublic: true, weight: 1 }],
    3000
  );

  const cppHello = await IsolatedRunner.executeCode(
    'cpp',
    '#include <iostream>\nint main() {\n  std::cout << "Hello from C++" << std::endl;\n  return 0;\n}',
    [{ id: 'cpp-hello', input: '', expectedOutput: 'Hello from C++', isPublic: true, weight: 1 }],
    3000
  );

  const javaHello = await IsolatedRunner.executeCode(
    'java',
    'public class Main {\n  public static void main(String[] args) {\n    System.out.println("Hello from Java");\n  }\n}',
    [{ id: 'java-hello', input: '', expectedOutput: 'Hello from Java', isPublic: true, weight: 1 }],
    3000
  );

  const timeoutCheck = await IsolatedRunner.executeCode(
    'python',
    'while True:\n  pass',
    [{ id: 'py-tle', input: '', expectedOutput: 'unreachable', isPublic: true, weight: 1 }],
    400
  );

  // Bounded concurrency check: 4 concurrent Python runs with MAX_CONCURRENT_EXECUTIONS
  const concurrentRuns = await Promise.all(
    [1, 2, 3, 4].map((n) =>
      IsolatedRunner.executeCode(
        'python',
        `print(${n} * 10)`,
        [{ id: `py-c${n}`, input: '', expectedOutput: `${n * 10}`, isPublic: true, weight: 1 }],
        3000
      )
    )
  );

  const queueAfter = IsolatedRunner.getQueueStats();
  const leftoverDirs = fs.existsSync(runnerDir)
    ? fs.readdirSync(runnerDir).filter((f) => f.startsWith('run_')).length
    : 0;
  const memAfter = process.memoryUsage();

  const summary = {
    elapsedMs: Date.now() - startMs,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    resolvedPythonCommand: resolvedPython,
    compilerVersions,
    executions: {
      python: { status: pythonHello.overallStatus, runtimeMs: pythonHello.runtimeMs, output: pythonHello.testResults[0]?.actualOutput, error: pythonHello.compilerError || pythonHello.testResults[0]?.errorMessage },
      cpp: { status: cppHello.overallStatus, runtimeMs: cppHello.runtimeMs, output: cppHello.testResults[0]?.actualOutput, error: cppHello.compilerError || cppHello.testResults[0]?.errorMessage },
      java: { status: javaHello.overallStatus, runtimeMs: javaHello.runtimeMs, output: javaHello.testResults[0]?.actualOutput, error: javaHello.compilerError || javaHello.testResults[0]?.errorMessage },
      timeoutEnforcement: { status: timeoutCheck.overallStatus, runtimeMs: timeoutCheck.runtimeMs },
      boundedConcurrency4RunsAllAccepted: concurrentRuns.every((r) => r.overallStatus === 'ACCEPTED'),
    },
    queueStatsAfter: queueAfter,
    leftoverTempDirs: leftoverDirs,
    memoryMB: {
      beforeRssMB: Number((memBefore.rss / 1024 / 1024).toFixed(2)),
      afterRssMB: Number((memAfter.rss / 1024 / 1024).toFixed(2)),
      afterHeapUsedMB: Number((memAfter.heapUsed / 1024 / 1024).toFixed(2)),
    },
  };

  logger.info('[StagingVerify] Docker staging compiler & IsolatedRunner verification completed', 'StagingVerify', summary);
  return summary;
}
