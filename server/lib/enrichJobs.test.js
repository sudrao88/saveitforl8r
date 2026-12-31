// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { createJobTracker, isStaleProcessing, STALE_PROCESSING_MS } from './enrichJobs.js';

describe('isStaleProcessing', () => {
  const now = 1_000_000_000;

  it('is false for a recent processing record', () => {
    expect(isStaleProcessing({ status: 'processing', createdAt: now - 1000 }, now)).toBe(false);
  });

  it('is true once a processing record is older than the threshold', () => {
    expect(isStaleProcessing({ status: 'processing', createdAt: now - STALE_PROCESSING_MS - 1 }, now)).toBe(true);
  });

  it('ignores records that are not processing or have no timestamp', () => {
    expect(isStaleProcessing({ status: 'completed', createdAt: 0 }, now)).toBe(false);
    expect(isStaleProcessing({ status: 'processing' }, now)).toBe(false);
    expect(isStaleProcessing(undefined, now)).toBe(false);
  });
});

describe('createJobTracker', () => {
  const job = { memoryId: 'm1', userId: 'u1', requestId: 'r1' };

  it('writes a job result once', async () => {
    const persist = vi.fn().mockResolvedValue();
    const tracker = createJobTracker(persist);
    const { settle } = tracker.begin(job);

    await settle('completed', { summary: 's' });
    await settle('failed');

    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(job, 'completed', { summary: 's' });
  });

  it('fails jobs that have no result yet on shutdown', async () => {
    const persist = vi.fn().mockResolvedValue();
    const tracker = createJobTracker(persist);
    const done = tracker.begin({ ...job, memoryId: 'done' });
    tracker.begin({ ...job, memoryId: 'running' });
    tracker.begin({ ...job, memoryId: 'queued' });
    await done.settle('completed', {});
    persist.mockClear();

    expect(await tracker.failAll()).toBe(2);

    expect(persist.mock.calls.map(([j, status]) => [j.memoryId, status])).toEqual([
      ['running', 'failed'],
      ['queued', 'failed'],
    ]);
  });

  it('does not let a job overwrite the failure recorded at shutdown', async () => {
    const persist = vi.fn().mockResolvedValue();
    const tracker = createJobTracker(persist);
    const { settle } = tracker.begin(job);

    await tracker.failAll();
    await settle('completed', {});

    expect(persist).toHaveBeenCalledTimes(1);
    expect(persist).toHaveBeenCalledWith(job, 'failed', null);
  });

  it('stops tracking a job when it ends', async () => {
    const persist = vi.fn().mockResolvedValue();
    const tracker = createJobTracker(persist);
    const { end } = tracker.begin(job);
    expect(tracker.size()).toBe(1);

    end();

    expect(tracker.size()).toBe(0);
    expect(await tracker.failAll()).toBe(0);
    expect(persist).not.toHaveBeenCalled();
  });
});
