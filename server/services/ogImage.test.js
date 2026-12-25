// @vitest-environment node
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../lib/ssrf.js', () => ({
  isPublicDestination: vi.fn(async (url) => !url.includes('private.test')),
}));

import { fetchOgImages, readBodyCapped } from './ogImage.js';
import { isPublicDestination } from '../lib/ssrf.js';

const streamOf = (chunks, { endless = false } = {}) => {
  let i = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      if (endless) return controller.enqueue(new Uint8Array(64 * 1024));
      if (i < chunks.length) return controller.enqueue(chunks[i++]);
      controller.close();
    },
    cancel() { cancelled = true; },
  });
  return { body, wasCancelled: () => cancelled };
};

const response = (body, { status = 200, headers = {} } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers(headers),
  body,
});

const html = (imageUrl) => new TextEncoder().encode(
  `<html><head><meta property="og:image" content="${imageUrl}"><meta property="og:title" content="Hello"></head></html>`
);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('readBodyCapped', () => {
  it('returns the whole body when it fits', async () => {
    const { body } = streamOf([new Uint8Array([1, 2]), new Uint8Array([3])]);
    expect([...(await readBodyCapped(response(body), 10))]).toEqual([1, 2, 3]);
  });

  it('rejects an oversized body and stops reading it', async () => {
    const { body, wasCancelled } = streamOf([], { endless: true });
    expect(await readBodyCapped(response(body), 100_000)).toBeNull();
    expect(wasCancelled()).toBe(true);
  });

  it('truncates instead of rejecting when asked to', async () => {
    const { body } = streamOf([new Uint8Array(40), new Uint8Array(40)]);
    expect((await readBodyCapped(response(body), 50, { truncate: true })).length).toBe(50);
  });
});

describe('fetchOgImages', () => {
  it('returns a preview for a page with an og:image', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url) => (
      url === 'https://site.test/post'
        ? response(streamOf([html('/cover.png')]).body, { headers: { 'content-type': 'text/html' } })
        : response(streamOf([new Uint8Array([9, 9, 9])]).body, { headers: { 'content-type': 'image/png' } })
    )));

    const previews = await fetchOgImages(['https://site.test/post']);

    expect(previews).toEqual([{
      url: 'https://site.test/post',
      imageData: `data:image/png;base64,${Buffer.from([9, 9, 9]).toString('base64')}`,
      imageMimeType: 'image/png',
      title: 'Hello',
    }]);
    expect(fetch.mock.calls[1][0]).toBe('https://site.test/cover.png');
  });

  it('drops an image that streams past the size cap without a Content-Length', async () => {
    const image = streamOf([], { endless: true });
    vi.stubGlobal('fetch', vi.fn(async (url) => (
      url === 'https://site.test/post'
        ? response(streamOf([html('https://site.test/huge.png')]).body, { headers: { 'content-type': 'text/html' } })
        : response(image.body, { headers: { 'content-type': 'image/png' } })
    )));

    expect(await fetchOgImages(['https://site.test/post'])).toEqual([]);
    expect(image.wasCancelled()).toBe(true);
  });

  it('does not connect to an og:image that points at a private destination', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => (
      response(streamOf([html('http://private.test/secret.png')]).body, { headers: { 'content-type': 'text/html' } })
    )));

    expect(await fetchOgImages(['https://site.test/post'])).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('re-validates every redirect hop', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => (
      response(null, { status: 302, headers: { location: 'http://private.test/admin' } })
    )));

    expect(await fetchOgImages(['https://site.test/post'])).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(isPublicDestination).toHaveBeenLastCalledWith('http://private.test/admin');
  });
});
