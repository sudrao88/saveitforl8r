import { describe, it, expect } from 'vitest';
import { selectEnrichmentResubmits, RESUBMIT_MIN_AGE_MS } from './enrichmentResume';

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
