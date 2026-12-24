import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { logger } from '../../utils/logger.js';

/**
 * Isolation for participant code.
 *
 * On Linux, when the judge runs as root (the Docker images do), every run gets its own
 * unprivileged user ID. That user cannot read the server's environment (database URL, JWT
 * secret), the application folder, or another participant's files, and everything it starts is
 * killed when the run ends.
 *
 * Anywhere else (Windows or macOS laptops, a non-root process) that is impossible, so the judge
 * refuses to run participant code in production. Use the Docker setup for the real event.
 */
const UID_BASE = 61000;
const UID_SLOTS = 64;
const freeUids = Array.from({ length: UID_SLOTS }, (_, i) => UID_BASE + i);

let supported: boolean | null = null;

export function isUserIsolationAvailable(): boolean {
  if (supported !== null) return supported;
  supported = false;
  if (process.platform === 'linux' && process.getuid?.() === 0) {
    const probe = spawnSync('prlimit', ['--nproc=64', 'true'], { uid: UID_BASE, gid: UID_BASE, timeout: 5000 });
    supported = !probe.error && probe.status === 0;
  }
  if (!supported) {
    logger.warn(
      'Participant code will run WITHOUT user isolation on this machine. Fine for development only.',
      'Sandbox'
    );
  }
  return supported;
}

export function assertExecutionAllowed(): void {
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_UNSAFE_EXECUTION !== 'true' &&
    !isUserIsolationAvailable()
  ) {
    const err: any = new Error(
      'Code execution is switched off because this server cannot isolate participant code. Deploy with the provided Docker images.'
    );
    err.statusCode = 503;
    err.code = 'EXECUTION_SANDBOX_UNAVAILABLE';
    throw err;
  }
}

/** Takes a private user ID for one run, or null when isolation is unavailable. */
export function acquireSandboxUid(): number | null {
  if (!isUserIsolationAvailable()) return null;
  const uid = freeUids.shift();
  if (uid === undefined) throw new Error('No free sandbox user available');
  return uid;
}

export function giveFolderToSandbox(dir: string, uid: number | null): void {
  if (uid === null) return;
  for (const name of fs.readdirSync(dir)) fs.chownSync(path.join(dir, name), uid, uid);
  fs.chownSync(dir, uid, uid);
  fs.chmodSync(dir, 0o700);
}

/** Wraps a command with resource limits. prlimit exec()s the command, so the PID stays the same. */
export function limitCommand(
  uid: number | null,
  cmd: string,
  args: string[],
  cpuSeconds: number
): { cmd: string; args: string[] } {
  if (uid === null) return { cmd, args };
  const maxProcesses = Math.max(64, Number(process.env.EXECUTION_MAX_PIDS) || 64);
  return {
    cmd: 'prlimit',
    args: [
      `--nproc=${maxProcesses}`,
      '--nofile=256',
      '--core=0',
      `--fsize=${32 * 1024 * 1024}`,
      `--cpu=${Math.max(2, Math.ceil(cpuSeconds) * 2 + 1)}`,
      '--',
      cmd,
      ...args,
    ],
  };
}

/** Kills every process that still belongs to this run, including detached background ones. */
export function killSandboxProcesses(uid: number | null): void {
  if (uid === null) return;
  for (let pass = 0; pass < 10; pass++) {
    let found = 0;
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      try {
        if (fs.statSync(`/proc/${name}`).uid !== uid) continue;
        const state = fs.readFileSync(`/proc/${name}/stat`, 'utf8').split(') ').pop()?.[0];
        if (state === 'Z') continue;
        process.kill(Number(name), 'SIGKILL');
        found++;
      } catch {
        // Process already gone
      }
    }
    if (found === 0) return;
  }
}

export function releaseSandboxUid(uid: number | null): void {
  if (uid === null) return;
  killSandboxProcesses(uid);
  // Shared temp folders must not become a way to pass answers between participants
  for (const dir of ['/tmp', '/var/tmp', '/dev/shm']) {
    try {
      for (const name of fs.readdirSync(dir)) {
        const file = path.join(dir, name);
        try {
          if (fs.lstatSync(file).uid === uid) fs.rmSync(file, { recursive: true, force: true });
        } catch {
          // Already removed
        }
      }
    } catch {
      // Folder does not exist
    }
  }
  freeUids.push(uid);
}
