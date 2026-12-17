import { describe, it, expect } from 'vitest';
import { IsolatedRunner } from '../src/services/execution/isolatedRunner.js';
import path from 'path';
import os from 'os';
import fs from 'fs';

describe('IsolatedRunner Platform-Aware Python Command Resolution', () => {
  it('always resolves to "python" on Windows (win32), even when python3 exists in PATH', () => {
    const fakePath = ['C:\\Windows\\System32', 'C:\\Users\\Test\\AppData\\Local\\Microsoft\\WindowsApps'].join(path.delimiter);
    const cmd = IsolatedRunner.resolvePythonCommand('win32', fakePath, (_dir, bin) => bin === 'python3' || bin === 'python');
    expect(cmd).toBe('python');
  });

  it('prefers "python3" on Linux when both python3 and python exist in PATH', () => {
    const linuxPath = '/usr/local/bin:/usr/bin:/bin';
    const cmd = IsolatedRunner.resolvePythonCommand('linux', linuxPath, (dir, bin) => dir === '/usr/bin' && (bin === 'python3' || bin === 'python'));
    expect(cmd).toBe('python3');
  });

  it('prefers "python3" on Linux when only python3 exists (e.g., Alpine / Debian)', () => {
    const linuxPath = '/usr/local/bin:/usr/bin';
    const cmd = IsolatedRunner.resolvePythonCommand('linux', linuxPath, (dir, bin) => dir === '/usr/bin' && bin === 'python3');
    expect(cmd).toBe('python3');
  });

  it('falls back safely to "python" on Linux when python3 is absent but python exists', () => {
    const linuxPath = '/usr/local/bin:/usr/bin';
    const cmd = IsolatedRunner.resolvePythonCommand('linux', linuxPath, (dir, bin) => dir === '/usr/bin' && bin === 'python');
    expect(cmd).toBe('python');
  });

  it('defaults to "python3" on Linux when PATH has no matching entries', () => {
    const cmd = IsolatedRunner.resolvePythonCommand('linux', '', () => false);
    expect(cmd).toBe('python3');
  });

  it('executes Python code, enforces timeout, cleans up temp dir, and releases bounded queue', async () => {
    const baseDir = path.join(os.tmpdir(), 'codebreak_runner');
    const beforeDirs = new Set(fs.existsSync(baseDir) ? fs.readdirSync(baseDir).filter((f) => f.startsWith('run_')) : []);

    const res = await IsolatedRunner.executeCode(
      'python',
      'n = int(input())\nprint(n * 2)',
      [{ id: 't1', input: '21', expectedOutput: '42', isPublic: true, weight: 1 }],
      3000
    );
    expect(res.overallStatus).toBe('ACCEPTED');
    expect(res.passedTests).toBe(1);

    const tleRes = await IsolatedRunner.executeCode(
      'python',
      'while True: pass',
      [{ id: 't2', input: '', expectedOutput: 'ok', isPublic: true, weight: 1 }],
      350
    );
    expect(tleRes.overallStatus).toBe('TIME_LIMIT_EXCEEDED');

    const stats = IsolatedRunner.getQueueStats();
    expect(stats.active).toBe(0);

    if (fs.existsSync(baseDir)) {
      const afterDirs = fs.readdirSync(baseDir).filter((f) => f.startsWith('run_') && !beforeDirs.has(f));
      expect(afterDirs.length).toBe(0);
    }
  });
});
