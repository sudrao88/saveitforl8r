/** Rendered width in pixels: sharp on a 2x card, small enough to keep in memory. */
const THUMBNAIL_WIDTH = 800;
const THUMBNAIL_QUALITY = 0.8;
const MAX_CACHED = 40;

const cache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

// PDFs are decoded one at a time: each can be up to 50 MB, and a grid can ask
// for many at once.
let queue: Promise<unknown> = Promise.resolve();

const renderFirstPage = async (dataUri: string): Promise<string> => {
  const [pdfjsLib, worker] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]);
  pdfjsLib.GlobalWorkerOptions.workerSrc = worker.default;

  // Decoded by hand because Chrome rejects fetch() on large data URIs.
  const binary = atob(dataUri.substring(dataUri.indexOf(',') + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  const task = pdfjsLib.getDocument({ data: bytes });
  try {
    const page = await (await task.promise).getPage(1);
    const scale = THUMBNAIL_WIDTH / page.getViewport({ scale: 1 }).width;
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(viewport.width);
    // The card shows only the top of the page, so a very long page is cropped.
    canvas.height = Math.round(Math.min(viewport.height, THUMBNAIL_WIDTH * 1.5));
    const canvasContext = canvas.getContext('2d');
    if (!canvasContext) throw new Error('No 2d canvas context');
    await page.render({ canvas, canvasContext, viewport }).promise;
    return canvas.toDataURL('image/jpeg', THUMBNAIL_QUALITY);
  } finally {
    await task.destroy();
  }
};

const cacheKey = (id: string, dataUri: string) => `${id}:${dataUri.length}`;

export const getCachedPdfThumbnail = (id: string, dataUri: string): string | undefined =>
  cache.get(cacheKey(id, dataUri));

/** First page of a PDF as a JPEG data URI. Rejects when it can't be rendered. */
export const getPdfThumbnail = (id: string, dataUri: string): Promise<string> => {
  const key = cacheKey(id, dataUri);
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const inFlight = pending.get(key);
  if (inFlight) return inFlight;

  const result = queue
    .then(() => renderFirstPage(dataUri))
    .then(thumbnail => {
      if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
      cache.set(key, thumbnail);
      return thumbnail;
    })
    .finally(() => pending.delete(key));
  pending.set(key, result);
  queue = result.catch(() => undefined);
  return result;
};
