import { Memory, isMemoryInFlight } from '../types';

/**
 * How old an in-flight note must be before a "the server has never heard of
 * it" answer is taken to mean its submission was lost. A newer note may still
 * be on its way to the server, from this device or another one.
 */
export const RESUBMIT_MIN_AGE_MS = 2 * 60 * 1000;

type ResumeCandidate = Pick<Memory, 'id' | 'timestamp' | 'enrichmentStatus' | 'isPending' | 'isDeleted' | '_decryptFailed'>;

/**
 * Picks the notes whose enrichment has to be submitted again when the app
 * starts. Everything else is left to the server: a note it is still working
 * on, or has a result for, is picked up by polling, and a note the server
 * gave up on (`failed_server`) waits for the user to retry it.
 *
 * Re-submitted:
 * - `failed_submit`: the request never reached the server.
 * - in flight, but the server answered `not_found`: the submission was lost
 *   (the app closed mid-request, or the server's record expired).
 *
 * @param results  Server answers for the in-flight notes, keyed by note id. A
 *   note with no answer (the lookup failed) is left alone.
 * @param activeIds  Notes this session is submitting right now.
 */
export const selectEnrichmentResubmits = (
  memories: ResumeCandidate[],
  results: Record<string, { status: string } | undefined>,
  activeIds: ReadonlySet<string>,
  now: number = Date.now(),
): string[] =>
  memories
    .filter(m => {
      if (m.isDeleted || m._decryptFailed || activeIds.has(m.id)) return false;
      if (m.enrichmentStatus === 'failed_submit') return true;
      return isMemoryInFlight(m)
        && results[m.id]?.status === 'not_found'
        && now - m.timestamp > RESUBMIT_MIN_AGE_MS;
    })
    .map(m => m.id);
