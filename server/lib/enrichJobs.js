/**
 * Tracks enrichment jobs held in this process's memory.
 *
 * A job is accepted with an immediate response and then runs in the
 * background, so nothing outside this process knows it exists. This module
 * makes sure every accepted job ends with a recorded result: its own, a
 * failure when it could not run, or a failure when the instance is stopped
 * while it is queued or running.
 */

// A job that is still 'processing' this long after it started running is not
// coming back: the instance that held it was killed before it could record a
// failure. The longest a job legitimately runs is about 4 minutes.
export const STALE_PROCESSING_MS = 10 * 60 * 1000;

// A job that has not started yet is waiting in the queue, which is not a
// failure. The queue holds at most 100 jobs behind 20 running ones, so the
// longest wait is about 5 rounds of 4 minutes. Past that plus the running
// allowance, the instance that queued it is gone.
export const STALE_QUEUED_MS = 30 * 60 * 1000;

/**
 * True when a 'processing' record is old enough to be reported as failed.
 * A record with `startedAt` is measured from when the job began running; one
 * without it is still queued and gets the longer queue allowance.
 */
export const isStaleProcessing = (data, now = Date.now()) => {
  if (data?.status !== 'processing') return false;
  if (typeof data.startedAt === 'number') return now - data.startedAt > STALE_PROCESSING_MS;
  return typeof data.createdAt === 'number' && now - data.createdAt > STALE_QUEUED_MS;
};

/**
 * @param {(job: object, status: string, result: object|null) => Promise<void>} persist
 *   Writes a job's final status.
 */
export const createJobTracker = (persist) => {
  const jobs = new Set();
  let idleWaiters = [];

  /** Register an accepted job. `job` is passed back to `persist` unchanged. */
  const begin = (job) => {
    const entry = { job, settled: false };
    jobs.add(entry);
    return {
      /** Record the final result. Only the first call for a job is written. */
      settle: async (status, result = null) => {
        if (entry.settled) return;
        entry.settled = true;
        await persist(job, status, result);
      },
      /** Stop tracking the job once its work has ended. */
      end: () => {
        jobs.delete(entry);
        if (jobs.size === 0) {
          for (const wake of idleWaiters) wake();
          idleWaiters = [];
        }
      },
    };
  };

  /** Mark every job without a final result as failed. */
  const failAll = async () => {
    const pending = [...jobs].filter((entry) => !entry.settled);
    for (const entry of pending) entry.settled = true;
    await Promise.all(pending.map((entry) => persist(entry.job, 'failed', null)));
    return pending.length;
  };

  /**
   * Called on shutdown. Gives running jobs up to `graceMs` to finish and
   * record their own results, then marks whatever is left as failed. Returns
   * how many were marked failed.
   */
  const drain = async (graceMs) => {
    if (jobs.size > 0 && graceMs > 0) {
      let timer;
      await Promise.race([
        new Promise((resolve) => { idleWaiters.push(resolve); }),
        new Promise((resolve) => { timer = setTimeout(resolve, graceMs); }),
      ]);
      clearTimeout(timer);
    }
    return failAll();
  };

  return { begin, failAll, drain, size: () => jobs.size };
};
