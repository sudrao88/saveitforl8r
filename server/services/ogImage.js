/**
 * Open Graph image fetching service — extracts og:image preview images
 * from URLs found in user notes during enrichment.
 */
import { isPublicDestination } from '../lib/ssrf.js';

const MAX_URLS = 3;
const HTML_FETCH_TIMEOUT_MS = 5_000;
const IMAGE_FETCH_TIMEOUT_MS = 5_000;
const GLOBAL_TIMEOUT_MS = 10_000;
const MAX_HTML_BYTES = 50_000;
const MAX_IMAGE_BYTES = 500_000;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

const USER_AGENT = 'Mozilla/5.0 (compatible; SaveItForL8R/1.0; +https://saveitforl8r.com)';
const MAX_REDIRECTS = 3;

/**
 * Fetch a URL with manual redirect following, validating each hop against SSRF
 * (including what the hostname resolves to).
 *
 * Returns `{ response, done }`, or null if any hop fails. The timeout covers
 * every hop AND the body: it keeps running until the caller calls `done()`,
 * so a server that sends headers and then stalls or streams forever is still
 * cut off. `outerSignal` lets the caller abort the whole operation.
 */
const safeFetch = async (url, options, timeoutMs, outerSignal) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  const done = () => clearTimeout(timeout);
  const signal = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal;

  let currentUrl = url;
  try {
    for (let i = 0; i <= MAX_REDIRECTS; i++) {
      if (!(await isPublicDestination(currentUrl))) {
        console.warn(`[OG] SSRF blocked: ${currentUrl}`);
        done();
        return null;
      }

      const response = await fetch(currentUrl, { ...options, signal, redirect: 'manual' });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel().catch(() => {});
        if (!location) break;
        currentUrl = new URL(location, currentUrl).href;
        continue;
      }

      return { response, done };
    }
    console.warn(`[OG] Too many redirects for ${url}`);
  } catch (err) {
    console.warn(`[OG] Fetch failed for ${currentUrl}: ${err.message}`);
  }
  done();
  return null;
};

/**
 * Read a response body without ever buffering more than `maxBytes`.
 * Over the cap: returns the first `maxBytes` when `truncate` is set, else null.
 * The declared Content-Length is not trusted — it can be absent or wrong.
 */
export const readBodyCapped = async (response, maxBytes, { truncate = false } = {}) => {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
      if (total > maxBytes) {
        if (!truncate) return null;
        break;
      }
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, maxBytes);
};

/**
 * Extract meta tag content from HTML using regex.
 * Searches for <meta property="..." content="..."> and <meta name="..." content="..."> patterns.
 */
const extractMetaContent = (html, propertyOrName) => {
  // Match both property="X" and name="X" attributes, with content in either order
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${propertyOrName}["'][^>]+content=["']([^"']+)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${propertyOrName}["']`, 'i'),
  ];

  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
};

/**
 * Extract image URL from link rel="image_src" tag.
 */
const extractLinkImageSrc = (html) => {
  const pattern = /<link[^>]+rel=["']image_src["'][^>]+href=["']([^"']+)["']/i;
  const match = html.match(pattern);
  return match?.[1] || null;
};

/**
 * Find the best preview image URL from HTML meta tags.
 * Priority: og:image > twitter:image > twitter:image:src > link[rel=image_src]
 */
const findPreviewImageUrl = (html) => {
  return (
    extractMetaContent(html, 'og:image') ||
    extractMetaContent(html, 'twitter:image') ||
    extractMetaContent(html, 'twitter:image:src') ||
    extractLinkImageSrc(html) ||
    null
  );
};

/**
 * Resolve a potentially relative URL against a base URL.
 */
const resolveUrl = (imageUrl, pageUrl) => {
  try {
    return new URL(imageUrl, pageUrl).href;
  } catch {
    return null;
  }
};

/**
 * Fetch the HTML <head> of a page (limited to MAX_HTML_BYTES).
 * Uses safeFetch to validate each redirect hop against SSRF.
 */
const fetchHtmlHead = async (url, signal) => {
  const fetched = await safeFetch(
    url,
    { headers: { 'User-Agent': USER_AGENT, Accept: 'text/html' } },
    HTML_FETCH_TIMEOUT_MS,
    signal
  );
  if (!fetched) return null;
  const { response, done } = fetched;
  try {
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok || (!contentType.includes('text/html') && !contentType.includes('application/xhtml'))) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const head = await readBodyCapped(response, MAX_HTML_BYTES, { truncate: true });
    return new TextDecoder('utf-8', { fatal: false }).decode(head);
  } catch (err) {
    console.warn(`[OG] fetchHtmlHead failed for ${url}: ${err.message}`);
    return null;
  } finally {
    done();
  }
};

/**
 * Fetch an image and convert it to a base64 data URI.
 * Uses safeFetch to validate each redirect hop against SSRF.
 */
const fetchImageAsBase64 = async (imageUrl, signal) => {
  const fetched = await safeFetch(
    imageUrl,
    { headers: { 'User-Agent': USER_AGENT } },
    IMAGE_FETCH_TIMEOUT_MS,
    signal
  );
  if (!fetched) return null;
  const { response, done } = fetched;
  try {
    const contentType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const contentLength = parseInt(response.headers.get('content-length') || '0', 10);
    if (!response.ok || !ALLOWED_IMAGE_TYPES.includes(contentType) || contentLength > MAX_IMAGE_BYTES) {
      await response.body?.cancel().catch(() => {});
      return null;
    }

    // Stops reading at the cap, so an oversized or endless body is never buffered.
    const bytes = await readBodyCapped(response, MAX_IMAGE_BYTES);
    if (!bytes) return null;

    return {
      dataUri: `data:${contentType};base64,${bytes.toString('base64')}`,
      mimeType: contentType,
    };
  } catch (err) {
    console.warn(`[OG] fetchImageAsBase64 failed for ${imageUrl}: ${err.message}`);
    return null;
  } finally {
    done();
  }
};

/**
 * Fetch a single URL's Open Graph preview image and metadata.
 * Returns a LinkPreview object or null on failure.
 */
const fetchSingleOgImage = async (url, signal) => {
  try {
    const html = await fetchHtmlHead(url, signal);
    if (!html) return null;

    const rawImageUrl = findPreviewImageUrl(html);
    if (!rawImageUrl) return null;

    const resolvedImageUrl = resolveUrl(rawImageUrl, url);
    if (!resolvedImageUrl) return null;

    // safeFetch validates the image URL (and each redirect) before connecting.
    const imageResult = await fetchImageAsBase64(resolvedImageUrl, signal);
    if (!imageResult) return null;

    const preview = {
      url,
      imageData: imageResult.dataUri,
      imageMimeType: imageResult.mimeType,
    };

    const title = extractMetaContent(html, 'og:title');
    const description = extractMetaContent(html, 'og:description');
    if (title) preview.title = title;
    if (description) preview.description = description;

    return preview;
  } catch (err) {
    console.warn(`[OG] fetchSingleOgImage failed for ${url}: ${err.message}`);
    return null;
  }
};

/**
 * Fetch Open Graph preview images for an array of URLs.
 * Processes up to MAX_URLS URLs concurrently with a global timeout.
 * Never throws — returns an empty array on failure.
 *
 * @param {string[]} urls - URLs already validated by extractUrls (public only)
 * @returns {Promise<Array<{url: string, imageData: string, imageMimeType: string, title?: string, description?: string}>>}
 */
export const fetchOgImages = async (urls) => {
  if (!urls || urls.length === 0) return [];

  const urlsToProcess = urls.slice(0, MAX_URLS);

  // Aborting on the global timeout actually stops the in-flight requests,
  // instead of abandoning them to keep downloading in the background.
  const controller = new AbortController();
  let globalTimer;
  try {
    const results = await Promise.race([
      Promise.allSettled(urlsToProcess.map((url) => fetchSingleOgImage(url, controller.signal))),
      new Promise((_, reject) => {
        globalTimer = setTimeout(() => reject(new Error('OG image fetch global timeout')), GLOBAL_TIMEOUT_MS);
      }),
    ]);

    return results
      .filter((r) => r.status === 'fulfilled' && r.value !== null)
      .map((r) => r.value);
  } catch (err) {
    console.warn(`[OG] fetchOgImages failed: ${err.message}`);
    return [];
  } finally {
    clearTimeout(globalTimer);
    controller.abort();
  }
};
