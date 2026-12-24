import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import crypto from 'crypto';
import { logger } from '../../utils/logger.js';
import { SubmissionStatus } from '@prisma/client';
import {
  acquireSandboxUid,
  assertExecutionAllowed,
  giveFolderToSandbox,
  killSandboxProcesses,
  limitCommand,
  releaseSandboxUid,
} from './sandbox.js';

/** Large enough for every built-in test; output beyond this is a runaway program. */
const MAX_STDIN_BYTES = 8 * 1024 * 1024;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
/** Longest output echoed back to the browser */
const MAX_ECHO_CHARS = 10_000;

const echo = (text: string) =>
  text.length > MAX_ECHO_CHARS ? `${text.slice(0, MAX_ECHO_CHARS)}\n... (output shortened)` : text;

class BoundedExecutionQueue {
  private active = 0;
  private queue: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxQueueSize: number = 80,
    private readonly queueTimeoutMs: number = 20000
  ) {}

  getStats() {
    return {
      active: this.active,
      queued: this.queue.length,
      maxConcurrency: this.maxConcurrency,
    };
  }

  acquire(): Promise<void> {
    if (this.active < this.maxConcurrency) {
      this.active++;
      return Promise.resolve();
    }

    if (this.queue.length >= this.maxQueueSize) {
      const err: any = new Error('Code execution queue is currently full. Please retry in a few seconds.');
      err.statusCode = 503;
      err.code = 'EXECUTION_QUEUE_BUSY';
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.queue.indexOf(entry);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          const err: any = new Error('Timed out waiting for an available execution worker. Please retry.');
          err.statusCode = 503;
          err.code = 'EXECUTION_QUEUE_TIMEOUT';
          reject(err);
        }, this.queueTimeoutMs),
      };
      this.queue.push(entry);
    });
  }

  release(): void {
    const next = this.queue.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}

export interface TestCaseInput {
  id: string;
  input: string;
  expectedOutput: string;
  isPublic: boolean;
  weight: number;
}

export interface TestCaseResult {
  testCaseId: string;
  isPublic: boolean;
  passed: boolean;
  input?: string;
  expectedOutput?: string;
  actualOutput?: string;
  runtimeMs: number;
  memoryKb?: number;
  status: SubmissionStatus;
  errorMessage?: string;
}

export interface ExecutionResult {
  overallStatus: SubmissionStatus;
  score: number;
  totalScore: number;
  runtimeMs: number;
  compilationTimeMs?: number;
  memoryKb: number;
  passedTests: number;
  totalTests: number;
  testResults: TestCaseResult[];
  compilerError?: string;
}

export class IsolatedRunner {
  private static tempBaseDir = path.join(os.tmpdir(), 'codebreak_runner');
  private static readonly COMPILE_TIMEOUT_MS = 15000;
  private static readonly maxConcurrency = (() => {
    const configured = Number(process.env.MAX_CONCURRENT_EXECUTIONS);
    if (Number.isFinite(configured) && configured >= 1) {
      return Math.floor(configured);
    }
    // Conservative default for 512MB Render containers vs larger local/upgraded nodes
    return os.totalmem() <= 1024 * 1024 * 1024 ? 2 : Math.min(4, Math.max(2, os.cpus().length));
  })();
  private static readonly executionQueue = new BoundedExecutionQueue(IsolatedRunner.maxConcurrency);

  static getQueueStats() {
    return this.executionQueue.getStats();
  }

  private static killProcessTree(child: ReturnType<typeof spawn>, uid: number | null = null) {
    try {
      killSandboxProcesses(uid);
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill', ['/pid', child.pid.toString(), '/f', '/t']);
      } else {
        // Children run in their own process group, so this also stops anything they started
        if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // Group already gone
          }
        }
        child.kill('SIGKILL');
      }
    } catch {
      // Ignore kill errors
    }
  }

  private static ensureBaseDir() {
    if (!fs.existsSync(this.tempBaseDir)) {
      fs.mkdirSync(this.tempBaseDir, { recursive: true });
    }
    // Participant code may pass through this folder but not list who else is running
    if (process.platform !== 'win32') fs.chmodSync(this.tempBaseDir, 0o711);
  }

  /**
   * Constructs an execution environment with access to all installed compilers & runtimes
   * (Python, Java, GCC, G++) without leaking server secrets or database credentials.
   */
  private static getExecutionEnv(workDir: string): Record<string, string> {
    let currentPath = process.env.PATH || '';

    // Automatically discover WinLibs / MinGW bin directory if installed via winget or chocolatey
    const candidateDirs = [
      path.join(
        process.env.LOCALAPPDATA || 'C:\\Users\\Lenovo\\AppData\\Local',
        'Microsoft',
        'WinGet',
        'Packages',
        'BrechtSanders.WinLibs.POSIX.UCRT_Microsoft.Winget.Source_8wekyb3d8bbwe',
        'mingw64',
        'bin'
      ),
      'C:\\ProgramData\\chocolatey\\bin',
      'C:\\Program Files\\Java\\jdk-26.0.1\\bin',
    ];

    // Prioritize discovered compiler toolchains so matching runtime DLLs resolve first on Windows
    const priorityDirs = candidateDirs.filter((dir) => fs.existsSync(dir));
    if (priorityDirs.length > 0) {
      const pathEntries = currentPath.split(path.delimiter).filter((p) => p && !priorityDirs.includes(p));
      currentPath = [...priorityDirs, ...pathEntries].join(path.delimiter);
    }

    return {
      PATH: currentPath,
      PYTHONUNBUFFERED: '1',
      HOME: workDir,
      TMPDIR: workDir,
      TEMP: workDir,
      TMP: workDir,
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot || 'C:\\Windows',
            WINDIR: process.env.WINDIR || 'C:\\Windows',
          }
        : {}),
    };
  }

  /**
   * Resolve platform-appropriate Python executable:
   * - Windows: `python` (avoids Windows Store `python3.exe` alias)
   * - Linux / POSIX: prefer `python3`, falling back to `python`
   */
  static resolvePythonCommand(
    platform: NodeJS.Platform = process.platform,
    pathEnv: string = process.env.PATH || '',
    hasExecutable: (dir: string, bin: string) => boolean = (dir, bin) => {
      try {
        const candidate = platform === 'win32' ? path.win32.join(dir, bin) : path.posix.join(dir, bin);
        return fs.existsSync(candidate) && fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    }
  ): string {
    if (platform === 'win32') {
      return 'python';
    }

    const delimiter = ':';
    const dirs = pathEnv.split(delimiter).filter(Boolean);
    if (dirs.some((dir) => hasExecutable(dir, 'python3'))) {
      return 'python3';
    }
    if (dirs.some((dir) => hasExecutable(dir, 'python'))) {
      return 'python';
    }

    return 'python3';
  }

  /**
   * Run code against provided test cases within bounded concurrency limits
   */
  static async executeCode(
    language: string,
    code: string,
    testCases: TestCaseInput[],
    timeLimitMs = 3000,
    memoryLimitMb = 128
  ): Promise<ExecutionResult> {
    assertExecutionAllowed();
    await this.executionQueue.acquire();
    const runId = crypto.randomUUID();
    const workDir = path.join(this.tempBaseDir, `run_${runId}`);
    let uid: number | null = null;

    const normalizedLang = (language || '').toLowerCase().trim();

    try {
      this.ensureBaseDir();
      fs.mkdirSync(workDir, { recursive: true });
      uid = acquireSandboxUid();

      // 1. Prepare files and determine class/file names
      const { sourceFile, className } = this.writeSourceFile(workDir, normalizedLang, code);
      giveFolderToSandbox(workDir, uid);

      logger.info('Preparing code execution', 'IsolatedRunner', {
        language: normalizedLang,
        sourceFile: path.basename(sourceFile),
        className,
        testCasesCount: testCases.length,
      });

      // 2. Compilation step (for compiled languages Java, C++, C)
      let compilationTimeMs = 0;
      if (normalizedLang === 'java') {
        const compileResult = await this.compileJava(workDir, sourceFile, uid);
        compilationTimeMs = compileResult.compilationTimeMs;
        if (!compileResult.success) {
          logger.warn('Java compilation failed', 'IsolatedRunner', {
            error: compileResult.error,
            compilationTimeMs,
          });
          return this.createCompilationErrorResult(
            testCases,
            compileResult.error || 'Java Compilation Error',
            compilationTimeMs
          );
        }
      } else if (normalizedLang === 'cpp' || normalizedLang === 'c++') {
        const compileResult = await this.compileCpp(workDir, sourceFile, uid);
        compilationTimeMs = compileResult.compilationTimeMs;
        if (!compileResult.success) {
          logger.warn('C++ compilation failed', 'IsolatedRunner', {
            error: compileResult.error,
            compilationTimeMs,
          });
          return this.createCompilationErrorResult(
            testCases,
            compileResult.error || 'C++ Compilation Error',
            compilationTimeMs
          );
        }
      } else if (normalizedLang === 'c') {
        const compileResult = await this.compileC(workDir, sourceFile, uid);
        compilationTimeMs = compileResult.compilationTimeMs;
        if (!compileResult.success) {
          logger.warn('C compilation failed', 'IsolatedRunner', {
            error: compileResult.error,
            compilationTimeMs,
          });
          return this.createCompilationErrorResult(
            testCases,
            compileResult.error || 'C Compilation Error',
            compilationTimeMs
          );
        }
      }

      // 3. Execute test cases
      const results: TestCaseResult[] = [];
      let totalRuntime = 0;
      let peakMemoryKb = 0;
      let passedCount = 0;
      let totalWeight = 0;
      let earnedWeight = 0;

      for (const tc of testCases) {
        totalWeight += tc.weight;
        const testRes = await this.runSingleTestCase(
          workDir,
          normalizedLang,
          sourceFile,
          className,
          tc,
          timeLimitMs,
          memoryLimitMb,
          uid
        );
        results.push(testRes);
        totalRuntime = Math.max(totalRuntime, testRes.runtimeMs);
        if (testRes.memoryKb && testRes.memoryKb > peakMemoryKb) {
          peakMemoryKb = testRes.memoryKb;
        }

        if (testRes.passed) {
          passedCount++;
          earnedWeight += tc.weight;
        }
      }

      // Determine overall status
      let overallStatus: SubmissionStatus = 'ACCEPTED';
      if (passedCount === 0 && testCases.length > 0) {
        overallStatus = results[0].status || 'WRONG_ANSWER';
      } else if (passedCount < testCases.length) {
        const failedOne = results.find((r) => !r.passed);
        overallStatus = failedOne?.status || 'WRONG_ANSWER';
      }

      const baseFootprintKb =
        normalizedLang === 'java' ? 24576 : normalizedLang === 'python' ? 12288 : 4096;

      return {
        overallStatus,
        score: earnedWeight,
        totalScore: totalWeight,
        runtimeMs: totalRuntime,
        compilationTimeMs,
        memoryKb: peakMemoryKb > 0 ? peakMemoryKb : baseFootprintKb,
        passedTests: passedCount,
        totalTests: testCases.length,
        testResults: results,
      };
    } finally {
      // Stop leftovers and clean up BEFORE giving the slot to the next participant
      try {
        releaseSandboxUid(uid);
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch (e) {
        logger.warn('Failed to clean worker directory', 'IsolatedRunner', { workDir });
      }
      this.executionQueue.release();
    }
  }

  private static createCompilationErrorResult(
    testCases: TestCaseInput[],
    errorMessage: string,
    compilationTimeMs = 0
  ): ExecutionResult {
    return {
      overallStatus: 'COMPILATION_ERROR',
      score: 0,
      totalScore: testCases.reduce((acc, t) => acc + t.weight, 0),
      runtimeMs: 0,
      compilationTimeMs,
      memoryKb: 0,
      passedTests: 0,
      totalTests: testCases.length,
      compilerError: errorMessage,
      testResults: testCases.map((tc) => ({
        testCaseId: tc.id,
        isPublic: tc.isPublic,
        passed: false,
        input: tc.isPublic ? tc.input : undefined,
        expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
        actualOutput: tc.isPublic ? errorMessage : undefined,
        runtimeMs: 0,
        status: 'COMPILATION_ERROR',
        errorMessage,
      })),
    };
  }

  private static writeSourceFile(
    workDir: string,
    language: string,
    code: string
  ): { sourceFile: string; className?: string } {
    switch (language.toLowerCase()) {
      case 'python':
      case 'py': {
        const filePath = path.join(workDir, 'solution.py');
        fs.writeFileSync(filePath, code, 'utf-8');
        return { sourceFile: filePath };
      }

      case 'java': {
        // Detect Java class name to avoid javac "class X is public, should be in X.java" error
        let className = 'Main';
        const publicMatch = code.match(/public\s+class\s+([A-Za-z0-9_$]+)/);
        if (publicMatch && publicMatch[1]) {
          className = publicMatch[1];
        } else {
          const mainMatch = code.match(/class\s+([A-Za-z0-9_$]+)[\s\S]*?public\s+static\s+void\s+main/);
          if (mainMatch && mainMatch[1]) {
            className = mainMatch[1];
          }
        }
        const filePath = path.join(workDir, `${className}.java`);
        fs.writeFileSync(filePath, code, 'utf-8');
        return { sourceFile: filePath, className };
      }

      case 'cpp':
      case 'c++': {
        const filePath = path.join(workDir, 'solution.cpp');
        fs.writeFileSync(filePath, code, 'utf-8');
        return { sourceFile: filePath };
      }

      case 'c': {
        const filePath = path.join(workDir, 'solution.c');
        fs.writeFileSync(filePath, code, 'utf-8');
        return { sourceFile: filePath };
      }

      default: {
        const filePath = path.join(workDir, 'solution.py');
        fs.writeFileSync(filePath, code, 'utf-8');
        return { sourceFile: filePath };
      }
    }
  }

  private static async runCompilerCommand(
    cmd: string,
    args: string[],
    workDir: string,
    failPrefix: string,
    missingCompilerMsg: string,
    uid: number | null
  ): Promise<{ success: boolean; error?: string; compilationTimeMs: number }> {
    return new Promise((resolve) => {
      let compileStartNs = process.hrtime.bigint();
      const limited = limitCommand(uid, cmd, args, this.COMPILE_TIMEOUT_MS / 1000);
      const proc = spawn(limited.cmd, limited.args, {
        cwd: workDir,
        env: this.getExecutionEnv(workDir),
        detached: process.platform !== 'win32',
        ...(uid !== null ? { uid, gid: uid } : {}),
      });

      proc.once('spawn', () => {
        compileStartNs = process.hrtime.bigint();
      });

      const getCompilationTimeMs = () =>
        Math.max(0, Math.round(Number(process.hrtime.bigint() - compileStartNs) / 1_000_000));

      let stderr = '';
      let stdout = '';
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        this.killProcessTree(proc, uid);
      }, this.COMPILE_TIMEOUT_MS);

      proc.stderr.on('data', (d) => {
        if (stderr.length < 4000) stderr += d.toString();
      });
      proc.stdout.on('data', (d) => {
        if (stdout.length < 4000) stdout += d.toString();
      });

      proc.on('close', (code) => {
        clearTimeout(timer);
        const compilationTimeMs = getCompilationTimeMs();
        if (timedOut) {
          resolve({ success: false, error: `${failPrefix}: Compilation timed out`, compilationTimeMs });
        } else if (code === 0) {
          resolve({ success: true, compilationTimeMs });
        } else {
          const err = (stderr || stdout || failPrefix).trim();
          resolve({ success: false, error: err.slice(0, 2000), compilationTimeMs });
        }
      });

      proc.on('error', (err) => {
        clearTimeout(timer);
        resolve({
          success: false,
          error: `${missingCompilerMsg}: ${err.message}`,
          compilationTimeMs: getCompilationTimeMs(),
        });
      });
    });
  }

  private static async compileJava(
    workDir: string,
    sourceFile: string,
    uid: number | null
  ): Promise<{ success: boolean; error?: string; compilationTimeMs: number }> {
    const fileName = path.basename(sourceFile);
    return this.runCompilerCommand('javac', ['-J-XX:+UseSerialGC', fileName], workDir, 'Java Compilation failed', 'Java compiler not available', uid);
  }

  private static async compileCpp(
    workDir: string,
    sourceFile: string,
    uid: number | null
  ): Promise<{ success: boolean; error?: string; compilationTimeMs: number }> {
    const fileName = path.basename(sourceFile);
    const exeName = process.platform === 'win32' ? 'solution.exe' : 'solution';
    return this.runCompilerCommand('g++', ['-O2', '-std=c++17', '-o', exeName, fileName], workDir, 'C++ compilation failed', 'C++ compiler (g++) not available', uid);
  }

  private static async compileC(
    workDir: string,
    sourceFile: string,
    uid: number | null
  ): Promise<{ success: boolean; error?: string; compilationTimeMs: number }> {
    const fileName = path.basename(sourceFile);
    const exeName = process.platform === 'win32' ? 'solution.exe' : 'solution';
    return this.runCompilerCommand('gcc', ['-O2', '-std=c11', '-o', exeName, fileName], workDir, 'C compilation failed', 'C compiler (gcc) not available', uid);
  }

  private static async runSingleTestCase(
    workDir: string,
    language: string,
    sourceFile: string,
    className: string | undefined,
    tc: TestCaseInput,
    timeLimitMs: number,
    memoryLimitMb = 128,
    uid: number | null = null
  ): Promise<TestCaseResult> {
    const normalized = (language || '').toLowerCase().trim();
    const execEnv = this.getExecutionEnv(workDir);
    const isPython = normalized !== 'java' && normalized !== 'cpp' && normalized !== 'c++' && normalized !== 'c';

    let cmd = isPython ? this.resolvePythonCommand(process.platform, execEnv.PATH) : 'python';
    let args: string[] = [path.basename(sourceFile)];

    if (normalized === 'java') {
      cmd = 'java';
      const safeHeapMb = Math.max(32, Math.floor(memoryLimitMb));
      args = [`-Xmx${safeHeapMb}m`, '-XX:+UseSerialGC', '-cp', '.', className || 'Main'];
    } else if (normalized === 'cpp' || normalized === 'c++' || normalized === 'c') {
      const exeName = process.platform === 'win32' ? 'solution.exe' : './solution';
      cmd = path.join(workDir, exeName);
      args = [];
    }

    logger.info('Executing single test case', 'IsolatedRunner', {
      language: normalized,
      cmd,
      args,
      testCaseId: tc.id,
    });

    const firstAttempt = await this.spawnTestCaseProcess(workDir, cmd, args, execEnv, tc, timeLimitMs, memoryLimitMb, uid);
    if (
      isPython &&
      process.platform !== 'win32' &&
      cmd === 'python3' &&
      firstAttempt.status === 'RUNTIME_ERROR' &&
      firstAttempt.errorMessage?.includes('ENOENT')
    ) {
      logger.warn('python3 binary not found; falling back to python', 'IsolatedRunner', { testCaseId: tc.id });
      return this.spawnTestCaseProcess(workDir, 'python', args, execEnv, tc, timeLimitMs, memoryLimitMb, uid);
    }

    return firstAttempt;
  }

  private static sampleLinuxPidMemoryKb(pid: number): number {
    try {
      const statusText = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const hwmMatch = statusText.match(/VmHWM:\s+(\d+)\s+kB/i);
      if (hwmMatch) return parseInt(hwmMatch[1], 10);
      const rssMatch = statusText.match(/VmRSS:\s+(\d+)\s+kB/i);
      if (rssMatch) return parseInt(rssMatch[1], 10);
    } catch {
      // Process may have exited
    }
    return 0;
  }

  private static spawnTestCaseProcess(
    workDir: string,
    cmd: string,
    args: string[],
    execEnv: Record<string, string>,
    tc: TestCaseInput,
    timeLimitMs: number,
    memoryLimitMb = 128,
    uid: number | null = null
  ): Promise<TestCaseResult> {
    const memoryLimitKb = Math.max(8, Math.floor(memoryLimitMb)) * 1024;

    return new Promise((resolve) => {
      let startNs = process.hrtime.bigint();
      let isTimedOut = false;
      let isMemoryExceeded = false;
      let isOutputExceeded = false;
      let peakMemoryKb = 0;
      let execTimer: NodeJS.Timeout | null = null;
      let winProbe: ReturnType<typeof spawn> | null = null;
      let timerStarted = false;

      // Spawn with clean environment - NEVER leak database or server secrets
      const limited = limitCommand(uid, cmd, args, timeLimitMs / 1000);
      const child = spawn(limited.cmd, limited.args, {
        cwd: workDir,
        env: execEnv,
        detached: process.platform !== 'win32',
        ...(uid !== null ? { uid, gid: uid } : {}),
      });
      // A background process can keep the output pipe open for ever; stop it when the main one ends
      child.once('exit', () => {
        if (process.platform !== 'win32') this.killProcessTree(child, uid);
      });

      const startExecutionTimer = () => {
        if (timerStarted) return;
        timerStarted = true;
        startNs = process.hrtime.bigint();
        execTimer = setTimeout(() => {
          isTimedOut = true;
          this.killProcessTree(child, uid);
        }, timeLimitMs);
      };

      // Safety fallback in case 'spawn' never fires (e.g. OS hang before fork)
      const spawnGuardTimer = setTimeout(() => {
        if (!timerStarted) {
          isTimedOut = true;
          this.killProcessTree(child, uid);
        }
      }, Math.max(5000, timeLimitMs));
      if (typeof spawnGuardTimer.unref === 'function') spawnGuardTimer.unref();

      // Start execution timing & limit once the process actually starts running
      child.once('spawn', () => {
        clearTimeout(spawnGuardTimer);
        startExecutionTimer();
      });

      let stdout = '';
      let stderr = '';
      let memMonitorTimer: NodeJS.Timeout | null = null;
      let winMemSampling = false;

      const clearMonitors = () => {
        clearTimeout(spawnGuardTimer);
        if (execTimer) {
          clearTimeout(execTimer);
          execTimer = null;
        }
        if (memMonitorTimer) {
          clearInterval(memMonitorTimer);
          memMonitorTimer = null;
        }
        if (winProbe) {
          try {
            winProbe.kill();
          } catch {
            // Ignore
          }
          winProbe = null;
        }
      };

      if (child.pid) {
        if (process.platform === 'linux') {
          memMonitorTimer = setInterval(() => {
            if (!child.pid || isTimedOut || isMemoryExceeded) return;
            const kb = this.sampleLinuxPidMemoryKb(child.pid);
            if (kb > peakMemoryKb) peakMemoryKb = kb;
            if (kb > memoryLimitKb) {
              isMemoryExceeded = true;
              this.killProcessTree(child, uid);
            }
          }, 25);
        } else if (process.platform === 'win32') {
          // Sample at 150ms on Windows to reduce tasklist.exe spawn contention under concurrency
          memMonitorTimer = setInterval(() => {
            if (!child.pid || isTimedOut || isMemoryExceeded || winMemSampling) return;
            winMemSampling = true;
            const probe = spawn('tasklist', ['/FI', `PID eq ${child.pid}`, '/FO', 'CSV', '/NH']);
            winProbe = probe;
            let out = '';
            probe.stdout.on('data', (chunk) => {
              out += chunk.toString();
            });
            probe.on('close', () => {
              winMemSampling = false;
              if (winProbe === probe) winProbe = null;
              const match = out.match(/"([\d,]+)\s*K"/i);
              if (match) {
                const kb = parseInt(match[1].replace(/,/g, ''), 10);
                if (Number.isFinite(kb)) {
                  if (kb > peakMemoryKb) peakMemoryKb = kb;
                  if (kb > memoryLimitKb) {
                    isMemoryExceeded = true;
                    this.killProcessTree(child, uid);
                  }
                }
              }
            });
            probe.on('error', () => {
              winMemSampling = false;
              if (winProbe === probe) winProbe = null;
            });
          }, 150);
        }
        if (memMonitorTimer && typeof memMonitorTimer.unref === 'function') {
          memMonitorTimer.unref();
        }
      }

      // Guard child.stdin against EPIPE and cap stdin payload size
      if (child.stdin) {
        child.stdin.on('error', () => {
          // Safe to ignore EPIPE / ERR_STREAM_DESTROYED when child exits early
        });
        if (tc.input) {
          const rawInput = tc.input.length > MAX_STDIN_BYTES ? tc.input.slice(0, MAX_STDIN_BYTES) : tc.input;
          const inputData = rawInput.endsWith('\n') ? rawInput : `${rawInput}\n`;
          try {
            child.stdin.write(inputData);
          } catch {
            // Ignore synchronous write error if child already exited
          }
        }
        try {
          child.stdin.end();
        } catch {
          // Ignore stream end error
        }
      }

      child.stdout.on('data', (data) => {
        if (isOutputExceeded) return;
        stdout += data.toString();
        if (stdout.length > MAX_STDOUT_BYTES) {
          isOutputExceeded = true;
          this.killProcessTree(child, uid);
        }
      });

      child.stderr.on('data', (data) => {
        if (stderr.length < 10000) {
          stderr += data.toString();
        }
      });

      child.on('close', (exitCode) => {
        clearMonitors();
        const elapsedMs = Math.max(0, Math.round(Number(process.hrtime.bigint() - startNs) / 1_000_000));

        if (isMemoryExceeded) {
          resolve({
            testCaseId: tc.id,
            isPublic: tc.isPublic,
            passed: false,
            input: tc.isPublic ? tc.input : undefined,
            expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
            actualOutput: 'Memory Limit Exceeded',
            runtimeMs: elapsedMs,
            memoryKb: peakMemoryKb,
            status: 'RUNTIME_ERROR',
            errorMessage: `Memory Limit Exceeded (${Math.round(peakMemoryKb / 1024)}MB > ${memoryLimitMb}MB)`,
          });
          return;
        }

        if (isTimedOut) {
          resolve({
            testCaseId: tc.id,
            isPublic: tc.isPublic,
            passed: false,
            input: tc.isPublic ? tc.input : undefined,
            expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
            actualOutput: 'Time Limit Exceeded',
            runtimeMs: timeLimitMs,
            memoryKb: peakMemoryKb,
            status: 'TIME_LIMIT_EXCEEDED',
            errorMessage: 'Process exceeded time limit',
          });
          return;
        }

        if (isOutputExceeded) {
          resolve({
            testCaseId: tc.id,
            isPublic: tc.isPublic,
            passed: false,
            input: tc.isPublic ? tc.input : undefined,
            expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
            actualOutput: 'Output Limit Exceeded',
            runtimeMs: elapsedMs,
            memoryKb: peakMemoryKb,
            status: 'RUNTIME_ERROR',
            errorMessage: 'Program printed too much output',
          });
          return;
        }

        if (exitCode !== 0) {
          resolve({
            testCaseId: tc.id,
            isPublic: tc.isPublic,
            passed: false,
            input: tc.isPublic ? tc.input : undefined,
            expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
            actualOutput: stderr.slice(0, 500) || 'Runtime Error',
            runtimeMs: elapsedMs,
            memoryKb: peakMemoryKb,
            status: 'RUNTIME_ERROR',
            errorMessage: stderr.slice(0, 500),
          });
          return;
        }

        // Compare outputs using existing judging rules (normalize CRLF and line-trim)
        const normalize = (str: string) =>
          str.replace(/\r\n/g, '\n').trim().split('\n').map((l) => l.trim()).join('\n');

        const normalizedActual = normalize(stdout);
        const normalizedExpected = normalize(tc.expectedOutput);
        const passed = normalizedActual === normalizedExpected;

        // Preserve original multiline output, blank lines, and indentation for display
        // (strip only a single standard trailing newline emitted by println/print)
        const rawActualDisplay = stdout.replace(/\r\n/g, '\n').replace(/\n$/, '');
        const rawExpectedDisplay = tc.expectedOutput.replace(/\r\n/g, '\n').replace(/\n$/, '');

        resolve({
          testCaseId: tc.id,
          isPublic: tc.isPublic,
          passed,
          input: tc.isPublic ? tc.input : undefined,
          expectedOutput: tc.isPublic ? rawExpectedDisplay : undefined,
          actualOutput: tc.isPublic ? echo(rawActualDisplay) : undefined,
          runtimeMs: elapsedMs,
          memoryKb: peakMemoryKb,
          status: passed ? 'ACCEPTED' : 'WRONG_ANSWER',
        });
      });

      child.on('error', (err) => {
        clearMonitors();
        resolve({
          testCaseId: tc.id,
          isPublic: tc.isPublic,
          passed: false,
          input: tc.isPublic ? tc.input : undefined,
          expectedOutput: tc.isPublic ? tc.expectedOutput : undefined,
          actualOutput: 'Failed to spawn process',
          runtimeMs: 0,
          memoryKb: peakMemoryKb,
          status: 'RUNTIME_ERROR',
          errorMessage: err.message,
        });
      });
    });
  }
}
