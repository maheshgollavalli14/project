import os from 'os';

export interface ExecutionQueueConfig {
  maxConcurrentExecutions: number;
  maxQueueSize: number;
  workerCount: number;
  executionTimeoutMs: number;
  compileTimeoutMs: number;
  queueTimeoutMs: number;
  maxMemoryMb: number;
  maxCpuLimit: number;
  maxPids: number;
  maxRetries: number;
  jobRetentionMs: number;
  staleJobLeaseMs: number;
  workerMode: 'embedded' | 'remote';
  persistPath?: string;
}

export interface ScalingInputs {
  availableRamMb: number;
  cpuCount: number;
  queueLength: number;
  avgExecutionMs: number;
  activeWorkers: number;
  configuredMaxConcurrency: number;
  maxMemoryPerJobMb: number;
  maxCpuPerJob: number;
}

export interface ScalingRecommendation {
  recommendedConcurrency: number;
  recommendedWorkerInstances: number;
  ramConstrainedCap: number;
  cpuConstrainedCap: number;
  estimatedDrainSeconds: number;
  shouldScaleOut: boolean;
  reason: string;
}

/**
 * Loads validated, safe queue and worker limits from environment variables.
 * Never allows unbounded concurrency or negative/NaN thresholds.
 */
export function loadExecutionQueueConfig(
  env: NodeJS.ProcessEnv = process.env
): ExecutionQueueConfig {
  const totalRamMb = Math.max(256, Math.floor(os.totalmem() / (1024 * 1024)));
  const hostCpus = Math.max(1, os.cpus().length);

  const parseClampedInt = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.floor(n)));
  };

  const parseClampedFloat = (raw: string | undefined, fallback: number, min: number, max: number) => {
    const n = Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };

  // Reserve ~256 MB for Node/OS baseline; assume ~160 MB worst-case compiler burst per slot
  const safeRamSlots = Math.max(1, Math.floor((totalRamMb - 256) / 160));
  const defaultConcurrency =
    totalRamMb <= 1024 ? Math.min(2, safeRamSlots) : Math.min(4, Math.max(2, hostCpus), safeRamSlots);

  const maxMemoryMb = parseClampedInt(env.MAX_MEMORY_MB, 128, 32, 1024);
  const maxCpuLimit = parseClampedFloat(env.MAX_CPU_LIMIT, 1.0, 0.1, 8.0);
  const maxConcurrentExecutions = parseClampedInt(
    env.MAX_CONCURRENT_EXECUTIONS,
    defaultConcurrency,
    1,
    64
  );

  const workerMode: 'embedded' | 'remote' =
    env.WORKER_MODE === 'remote' ? 'remote' : 'embedded';

  return {
    maxConcurrentExecutions,
    maxQueueSize: parseClampedInt(env.MAX_QUEUE_SIZE, 500, 1, 2000),
    workerCount: parseClampedInt(env.WORKER_COUNT, maxConcurrentExecutions, 1, 64),
    executionTimeoutMs: parseClampedInt(env.EXECUTION_TIMEOUT_MS, 3000, 250, 30000),
    compileTimeoutMs: parseClampedInt(env.COMPILE_TIMEOUT_MS, 15000, 2000, 60000),
    queueTimeoutMs: parseClampedInt(env.QUEUE_TIMEOUT_MS, 180000, 1000, 600000),
    maxMemoryMb,
    maxCpuLimit,
    maxPids: parseClampedInt(env.EXECUTION_MAX_PIDS, 64, 16, 256),
    maxRetries: parseClampedInt(env.EXECUTION_MAX_RETRIES, 1, 0, 3),
    jobRetentionMs: parseClampedInt(env.JOB_RETENTION_MS, 5 * 60 * 1000, 10000, 60 * 60 * 1000),
    staleJobLeaseMs: parseClampedInt(env.WORKER_STALE_LEASE_MS, 30000, 5000, 180000),
    workerMode,
    persistPath: env.EXECUTION_QUEUE_PERSIST_PATH?.trim() || undefined,
  };
}

/**
 * Pure capacity advisor that bounds safe concurrency by available CPU, RAM,
 * queue backlog, and average execution time. Never recommends unlimited workers.
 */
export function computeScalingRecommendation(inputs: ScalingInputs): ScalingRecommendation {
  const usableRamMb = Math.max(0, inputs.availableRamMb - 256); // keep headroom for Node/OS
  const ramPerJobMb = Math.max(96, inputs.maxMemoryPerJobMb + 64); // compiler/JVM overhead margin
  const ramConstrainedCap = Math.max(1, Math.floor(usableRamMb / ramPerJobMb));

  const cpuPerJob = Math.max(0.25, inputs.maxCpuPerJob);
  const cpuConstrainedCap = Math.max(1, Math.floor(inputs.cpuCount / cpuPerJob));

  const hardwareCap = Math.max(1, Math.min(ramConstrainedCap, cpuConstrainedCap));
  const recommendedConcurrency = Math.min(inputs.configuredMaxConcurrency, hardwareCap);

  const avgMs = Math.max(250, inputs.avgExecutionMs || 1500);
  const effectiveSlots = Math.max(1, recommendedConcurrency);
  const estimatedDrainSeconds = Number(((inputs.queueLength * avgMs) / (effectiveSlots * 1000)).toFixed(2));

  // Scale out across additional independent worker instances if drain > 15s (capped at 16 instances)
  const targetDrainSeconds = 15;
  const neededSlots = Math.ceil((inputs.queueLength * avgMs) / (targetDrainSeconds * 1000));
  const recommendedWorkerInstances = Math.min(
    16,
    Math.max(1, Math.ceil(neededSlots / Math.max(1, effectiveSlots)))
  );

  const shouldScaleOut =
    inputs.queueLength > effectiveSlots * 3 && estimatedDrainSeconds > targetDrainSeconds;

  let reason = 'Within healthy capacity limits.';
  if (hardwareCap < inputs.configuredMaxConcurrency) {
    reason =
      ramConstrainedCap <= cpuConstrainedCap
        ? `Concurrency capped at ${hardwareCap} by available RAM (${Math.round(inputs.availableRamMb)} MB).`
        : `Concurrency capped at ${hardwareCap} by available CPU (${inputs.cpuCount} cores).`;
  } else if (shouldScaleOut) {
    reason = `Queue backlog (${inputs.queueLength}) needs ~${estimatedDrainSeconds}s to drain; scale out to ${recommendedWorkerInstances} worker instances.`;
  }

  return {
    recommendedConcurrency,
    recommendedWorkerInstances,
    ramConstrainedCap,
    cpuConstrainedCap,
    estimatedDrainSeconds,
    shouldScaleOut,
    reason,
  };
}
