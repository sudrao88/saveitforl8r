/**
 * Tracks enrichment jobs held in this process's memory.
 *
 * A job is accepted with an immediate response and then runs in the
 * background, so nothing outside this process knows it exists. This module
 * makes sure every accepted job ends with a recorded result: its own, a
 * failure when it could not run, or a failure when the instance is stopped
 * while it is queued or running.
 */

// A job that is still 'processing' this long after it was accepted is not
// coming back: the instance that held it was killed before it could record a
// failure. The longest a job legitimately takes is about 4 minutes plus its
// queue wait.
export const STALE_PROCESSING_MS = 10 * 60 * 1000;

/** True when a 'processing' record is old enough to be reported as failed. */
export const isStaleProcessing = (data, now = Date.now()) =>
  data?.status === 'processing' && typeof data.createdAt === 'number' && now - data.createdAt > STALE_PROCESSING_MS;

/**
 * @param {(job: object, status: string, result: object|null) => Promise<void>} persist
 *   Writes a job's final status.
 */
export const createJobTracker = (persist) => {
  const jobs = new Set();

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
      end: () => jobs.delete(entry),
    };
  };

  /** Mark every job without a final result as failed. Called on shutdown. */
  const failAll = async () => {
    const pending = [...jobs].filter((entry) => !entry.settled);
    for (const entry of pending) entry.settled = true;
    await Promise.all(pending.map((entry) => persist(entry.job, 'failed', null)));
    return pending.length;
  };

  return { begin, failAll, size: () => jobs.size };
};
