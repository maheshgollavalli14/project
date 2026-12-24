import { api } from './api.js';
import { ExecutionStatusEvent, getSocket } from './socket.js';

const FINISHED = ['COMPLETED', 'FAILED', 'TIMED_OUT', 'CANCELLED'];
const POLL_MS = 3000;

function describe(job: ExecutionStatusEvent): string {
  if (job.status === 'QUEUED') {
    const seconds = Math.max(1, Math.round(job.estimatedWaitMs / 1000));
    return `In the queue: position ${job.queuePosition}, about ${seconds}s. Your code is safe, please wait.`;
  }
  if (job.status === 'COMPILING') return 'Compiling your code...';
  return 'Running the tests...';
}

/**
 * Sends code to the judge queue and waits for the verdict. Updates arrive over the live socket;
 * slow polling covers a dropped connection, so a weak Wi-Fi signal cannot lose a result.
 */
export async function runOnJudge(
  questionId: string,
  kind: 'run' | 'submit',
  body: { code: string; language: string },
  onStatus: (text: string | null) => void
): Promise<{ success: boolean; data: any }> {
  const accepted = await api.post(`/api/questions/${questionId}/${kind}-async`, body);
  if (!accepted.data?.jobId) return accepted; // answered straight away

  const jobId: string = accepted.data.jobId;
  const socket = getSocket();
  let pushed: ExecutionStatusEvent | null = null;
  let wake: () => void = () => {};
  const listener = (event: ExecutionStatusEvent) => {
    if (event.jobId !== jobId) return;
    pushed = event;
    wake();
  };
  socket?.on('execution:status', listener);

  try {
    let job: ExecutionStatusEvent = accepted.data;
    while (!FINISHED.includes(job.status)) {
      onStatus(describe(job));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, POLL_MS);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
        if (pushed) wake();
      });
      if (pushed) {
        job = pushed;
        pushed = null;
        continue;
      }
      try {
        job = (await api.get(`/api/execution/jobs/${jobId}`)).data.job;
      } catch (err: any) {
        // Connection trouble: keep waiting. Anything else is a real answer from the server.
        if (err.statusCode !== 0 && err.code !== 'SERVER_UNAVAILABLE') throw err;
      }
    }
    if (!job.data) throw new Error(job.error || 'The judge could not finish. Please try again.');
    return { success: true, data: job.data };
  } finally {
    socket?.off('execution:status', listener);
    onStatus(null);
  }
}
