import { Memory, isMemoryInFlight } from '../types';

/**
 * How old an in-flight note must be before a "the server has no result for
 * this submission" answer is taken to mean the submission was lost. A newer
 * note may still be on its way to the server, from this device or another one.
 */
export const RESUBMIT_MIN_AGE_MS = 2 * 60 * 1000;

/** Extra wait added to a re-check so the note is safely past the age limit. */
const RECHECK_MARGIN_MS = 1_000;

type ResumeCandidate = Pick<
  Memory,
  'id' | 'timestamp' | 'enrichmentStatus' | 'enrichmentRequestId' | 'isPending' | 'isDeleted' | '_decryptFailed'
>;

type ServerAnswer = { status: string; requestId?: string };

/** Anything that can say whether a note is being submitted right now. */
type ActiveIds = { has(id: string): boolean };

/**
 * True when a result belongs to an earlier submission of this memory than the
 * one in flight. The server keeps a memory's last result for days, so after an
 * edit or retry a poll can reach the server before the new request has
 * replaced it.
 * - Result carries a requestId: it must match the memory's.
 * - Result has none (written by an older server): trust it only once the server
 *   has acknowledged this submission ('processing'), since by then the server
 *   has replaced the old record.
 */
export const isStaleResult = (
  memory: Pick<Memory, 'enrichmentRequestId' | 'enrichmentStatus'>,
  result: { requestId?: string } | undefined,
): boolean => {
  if (!memory.enrichmentRequestId) return false;
  if (result?.requestId) return result.requestId !== memory.enrichmentRequestId;
  return memory.enrichmentStatus !== 'processing';
};

/**
 * True when the server's answer shows it holds nothing for the submission
 * this note is waiting on: it has no record at all, or its only record is the
 * finished result of an earlier submission (which polling discards as stale,
 * so the note would otherwise wait forever).
 */
const serverLacksSubmission = (m: ResumeCandidate, result: ServerAnswer | undefined): boolean => {
  if (!result) return false; // the lookup failed: unknown, leave it alone
  if (result.status === 'not_found') return true;
  return (result.status === 'completed' || result.status === 'failed') && isStaleResult(m, result);
};

const isResumable = (m: ResumeCandidate, activeIds: ActiveIds): boolean =>
  !m.isDeleted && !m._decryptFailed && !activeIds.has(m.id);

/**
 * Picks the notes whose enrichment has to be submitted again when the app
 * starts. Everything else is left to the server: a note it is still working
 * on, or has a result for, is picked up by polling, and a note the server
 * gave up on (`failed_server`) waits for the user to retry it.
 *
 * Re-submitted:
 * - `failed_submit`: the request never reached the server.
 * - in flight, old enough, and the server holds nothing for this submission:
 *   it was lost (the app closed mid-request, or the server's record expired).
 *
 * @param results  Server answers for the in-flight notes, keyed by note id. A
 *   note with no answer (the lookup failed) is left alone.
 * @param activeIds  Notes this session is submitting right now.
 */
export const selectEnrichmentResubmits = (
  memories: ResumeCandidate[],
  results: Record<string, ServerAnswer | undefined>,
  activeIds: ActiveIds,
  now: number = Date.now(),
): string[] =>
  memories
    .filter(m => {
      if (!isResumable(m, activeIds)) return false;
      if (m.enrichmentStatus === 'failed_submit') return true;
      return isMemoryInFlight(m)
        && serverLacksSubmission(m, results[m.id])
        && now - m.timestamp > RESUBMIT_MIN_AGE_MS;
    })
    .map(m => m.id);

/**
 * How long to wait before asking the server again about notes that look lost
 * but are still too new to re-submit. Returns null when there are none, so
 * nothing needs to be scheduled.
 */
export const nextResumeCheckDelay = (
  memories: ResumeCandidate[],
  results: Record<string, ServerAnswer | undefined>,
  activeIds: ActiveIds,
  now: number = Date.now(),
): number | null => {
  const waits = memories
    .filter(m =>
      isResumable(m, activeIds)
      && isMemoryInFlight(m)
      && serverLacksSubmission(m, results[m.id])
      && now - m.timestamp <= RESUBMIT_MIN_AGE_MS)
    // A timestamp ahead of this device's clock would otherwise wait too long.
    .map(m => Math.min(RESUBMIT_MIN_AGE_MS, RESUBMIT_MIN_AGE_MS - (now - m.timestamp)) + RECHECK_MARGIN_MS);
  return waits.length > 0 ? Math.min(...waits) : null;
};
