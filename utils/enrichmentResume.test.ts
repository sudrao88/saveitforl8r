import { describe, it, expect } from 'vitest';
import { selectEnrichmentResubmits, nextResumeCheckDelay, RESUBMIT_MIN_AGE_MS } from './enrichmentResume';

const NOW = 1_000_000_000;
const OLD = NOW - RESUBMIT_MIN_AGE_MS - 1;
const note = (id: string, enrichmentStatus: any, extra: Record<string, unknown> = {}) =>
  ({ id, timestamp: OLD, enrichmentStatus, ...extra });
const none = new Set<string>();

describe('selectEnrichmentResubmits', () => {
  it('re-submits notes whose request never reached the server', () => {
    expect(selectEnrichmentResubmits([note('a', 'failed_submit')], {}, none, NOW)).toEqual(['a']);
  });

  it('leaves notes the server gave up on for the user to retry', () => {
    expect(selectEnrichmentResubmits([note('a', 'failed_server')], {}, none, NOW)).toEqual([]);
  });

  it('re-submits an in-flight note only when the server says it has no record', () => {
    const notes = [note('lost', 'submitting'), note('working', 'processing'), note('done', 'processing'), note('unasked', 'processing')];
    const results = { lost: { status: 'not_found' }, working: { status: 'processing' }, done: { status: 'completed' } };

    expect(selectEnrichmentResubmits(notes, results, none, NOW)).toEqual(['lost']);
  });

  it('gives a recent submission time to arrive before calling it lost', () => {
    const recent = note('a', 'submitting', { timestamp: NOW - 1000 });
    expect(selectEnrichmentResubmits([recent], { a: { status: 'not_found' } }, none, NOW)).toEqual([]);
  });

  it('skips notes being submitted right now, deleted notes and unreadable notes', () => {
    const notes = [
      note('active', 'failed_submit'),
      note('deleted', 'failed_submit', { isDeleted: true }),
      note('unreadable', 'failed_submit', { _decryptFailed: true }),
    ];
    expect(selectEnrichmentResubmits(notes, {}, new Set(['active']), NOW)).toEqual([]);
  });

  it('ignores completed notes', () => {
    expect(selectEnrichmentResubmits([note('a', 'completed')], { a: { status: 'not_found' } }, none, NOW)).toEqual([]);
  });
});

describe('selectEnrichmentResubmits with an older result still on the server', () => {
  const waiting = note('a', 'submitting', { enrichmentRequestId: 'req-new' });

  it('re-submits when the server only holds the result of an earlier submission', () => {
    expect(selectEnrichmentResubmits([waiting], { a: { status: 'completed', requestId: 'req-old' } }, none, NOW)).toEqual(['a']);
    expect(selectEnrichmentResubmits([waiting], { a: { status: 'failed', requestId: 'req-old' } }, none, NOW)).toEqual(['a']);
  });

  it('leaves a note whose own result is on the server for polling to apply', () => {
    expect(selectEnrichmentResubmits([waiting], { a: { status: 'completed', requestId: 'req-new' } }, none, NOW)).toEqual([]);
  });

  it('leaves a note the server is working on, whichever submission that is', () => {
    expect(selectEnrichmentResubmits([waiting], { a: { status: 'processing' } }, none, NOW)).toEqual([]);
  });

  it('gives a recent submission time to replace the older result', () => {
    const recent = { ...waiting, timestamp: NOW - 1000 };
    expect(selectEnrichmentResubmits([recent], { a: { status: 'completed', requestId: 'req-old' } }, none, NOW)).toEqual([]);
  });
});

describe('nextResumeCheckDelay', () => {
  it('returns null when nothing is waiting to become old enough', () => {
    const notes = [note('old', 'submitting'), note('working', 'processing', { timestamp: NOW - 1000 })];
    const results = { old: { status: 'not_found' }, working: { status: 'processing' } };
    expect(nextResumeCheckDelay(notes, results, none, NOW)).toBeNull();
  });

  it('waits until the newest-looking lost note passes the age limit', () => {
    const notes = [
      note('a', 'submitting', { timestamp: NOW - 30_000 }),
      note('b', 'submitting', { timestamp: NOW - 100_000 }),
    ];
    const results = { a: { status: 'not_found' }, b: { status: 'not_found' } };
    const delay = nextResumeCheckDelay(notes, results, none, NOW)!;
    expect(delay).toBeGreaterThan(RESUBMIT_MIN_AGE_MS - 100_000);
    expect(delay).toBeLessThan(RESUBMIT_MIN_AGE_MS - 100_000 + 5_000);
    // Once that time has passed, the note is re-submitted.
    expect(selectEnrichmentResubmits(notes, results, none, NOW + delay)).toEqual(['b']);
  });

  it('counts a recent note stuck behind an older result', () => {
    const recent = note('a', 'submitting', { timestamp: NOW - 1000, enrichmentRequestId: 'req-new' });
    expect(nextResumeCheckDelay([recent], { a: { status: 'completed', requestId: 'req-old' } }, none, NOW)).not.toBeNull();
  });

  it('never waits longer than the age limit, even if a note is dated in the future', () => {
    const future = note('a', 'submitting', { timestamp: NOW + 10 * 60_000 });
    expect(nextResumeCheckDelay([future], { a: { status: 'not_found' } }, none, NOW)).toBeLessThanOrEqual(RESUBMIT_MIN_AGE_MS + 1_000);
  });

  it('skips notes being submitted right now and notes with no answer', () => {
    const notes = [note('active', 'submitting', { timestamp: NOW - 1000 }), note('unasked', 'submitting', { timestamp: NOW - 1000 })];
    expect(nextResumeCheckDelay(notes, { active: { status: 'not_found' } }, new Set(['active']), NOW)).toBeNull();
  });
});
