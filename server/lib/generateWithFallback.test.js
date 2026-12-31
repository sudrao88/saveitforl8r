// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { generateWithFallback } from './generateWithFallback.js';

/** A Gemini call that never answers and rejects only when its signal aborts. */
const hangUntilAborted = ({ config }) => new Promise((_resolve, reject) => {
  config.abortSignal.addEventListener('abort', () => reject(new Error('aborted')));
});

const options = (overrides = {}) => ({
  primaryModel: 'primary',
  fallbackModel: 'fallback',
  request: { contents: [{ role: 'user', parts: [{ text: 'q' }] }], config: { responseMimeType: 'application/json' } },
  deadlineMs: 400,
  primaryTimeoutMs: 50,
  minFallbackMs: 20,
  ...overrides,
});

describe('generateWithFallback', () => {
  it('returns the primary response and passes the signal through config', async () => {
    const ai = { models: { generateContent: vi.fn().mockResolvedValue({ text: 'ok' }) } };

    const { response, usedFallback } = await generateWithFallback(ai, options());

    expect(response.text).toBe('ok');
    expect(usedFallback).toBe(false);
    const [args] = ai.models.generateContent.mock.calls[0];
    expect(args.model).toBe('primary');
    expect(args.config.abortSignal).toBeInstanceOf(AbortSignal);
    expect(args.config.responseMimeType).toBe('application/json');
    expect(args.requestOptions).toBeUndefined();
  });

  it('aborts a hung primary call and answers from the fallback', async () => {
    const ai = { models: { generateContent: vi.fn().mockImplementationOnce(hangUntilAborted).mockResolvedValueOnce({ text: 'fb' }) } };
    const onPrimaryError = vi.fn();

    const { response, usedFallback } = await generateWithFallback(ai, options({ onPrimaryError }));

    expect(response.text).toBe('fb');
    expect(usedFallback).toBe(true);
    expect(ai.models.generateContent.mock.calls[1][0].model).toBe('fallback');
    expect(onPrimaryError).toHaveBeenCalledTimes(1);
  });

  it('rejects inside the shared deadline when both calls hang', async () => {
    const ai = { models: { generateContent: vi.fn().mockImplementation(hangUntilAborted) } };

    const startedAt = Date.now();
    await expect(generateWithFallback(ai, options())).rejects.toThrow('aborted');

    expect(ai.models.generateContent).toHaveBeenCalledTimes(2);
    expect(Date.now() - startedAt).toBeLessThan(1000);
  });

  it('skips the fallback when too little time is left', async () => {
    const ai = { models: { generateContent: vi.fn().mockImplementation(hangUntilAborted) } };

    await expect(generateWithFallback(ai, options({ deadlineMs: 60, minFallbackMs: 50 }))).rejects.toThrow('aborted');

    expect(ai.models.generateContent).toHaveBeenCalledTimes(1);
  });
});
