import { describe, it, expect, vi } from 'vitest';
import {
  buildAttachmentSearchData,
  chunkRanges,
  cleanAttachmentText,
  extractAttachmentText,
  planChunks,
  CHUNK_CHARS,
  MAX_ATTACHMENT_CHUNKS,
  MAX_ATTACHMENT_TEXT_CHARS,
  MAX_NOTE_ATTACHMENT_TEXT_CHARS,
} from './attachmentText.js';

const sentence = 'The quick brown fox jumps over the lazy dog. ';
const image = (name, id) => ({ id, name, part: { inlineData: { data: 'AAAA', mimeType: 'image/png' } } });

// Fake Gemini client: generateContent answers from `textFor(part)`; every
// embedded text becomes a one-element vector holding its length.
const makeAi = (textFor) => ({
  models: {
    generateContent: vi.fn(async ({ contents }) => {
      const out = textFor(contents[0].parts[0]);
      if (out instanceof Error) throw out;
      return { text: out };
    }),
    embedContent: vi.fn(async ({ contents }) => ({
      embeddings: contents.map((c) => ({ values: [c.parts[0].text.length] })),
    })),
  },
});

describe('cleanAttachmentText', () => {
  it('collapses whitespace and strips tags and control characters', () => {
    expect(cleanAttachmentText('  Total:\n\n  <b>42</b>\t EUR\x07 ')).toBe('Total: 42 EUR');
  });

  it('treats the no-text marker and non-strings as empty', () => {
    expect(cleanAttachmentText('NO_TEXT')).toBe('');
    expect(cleanAttachmentText(' NO_TEXT\n')).toBe('');
    expect(cleanAttachmentText(undefined)).toBe('');
  });

  it('caps the length', () => {
    expect(cleanAttachmentText('x'.repeat(MAX_ATTACHMENT_TEXT_CHARS + 500))).toHaveLength(MAX_ATTACHMENT_TEXT_CHARS);
  });
});

describe('chunkRanges', () => {
  it('returns one range for short text', () => {
    expect(chunkRanges('short text')).toEqual([[0, 10]]);
  });

  it('covers the text without gaps or overlap, ending chunks at sentence ends', () => {
    const text = sentence.repeat(100);
    const ranges = chunkRanges(text);
    expect(ranges[0][0]).toBe(0);
    expect(ranges[ranges.length - 1][1]).toBe(text.length);
    ranges.forEach(([s, e], i) => {
      if (i > 0) expect(s).toBe(ranges[i - 1][1]);
      expect(e - s).toBeLessThanOrEqual(CHUNK_CHARS + 200);
      if (i < ranges.length - 1) expect(text.slice(s, e).endsWith('. ')).toBe(true);
    });
  });

  it('splits text with no spaces at the size limit', () => {
    expect(chunkRanges('x'.repeat(CHUNK_CHARS * 2))).toEqual([[0, CHUNK_CHARS], [CHUNK_CHARS, CHUNK_CHARS * 2]]);
  });

  it('folds a short tail into the previous chunk', () => {
    const ranges = chunkRanges('x'.repeat(CHUNK_CHARS + 50));
    expect(ranges).toEqual([[0, CHUNK_CHARS + 50]]);
  });
});

describe('planChunks', () => {
  it('gives every file a chunk before any gets a second, within the cap', () => {
    const long = { name: 'long', text: 'x'.repeat(CHUNK_CHARS * 20) };
    const short = { name: 'short', text: 'hello' };
    const planned = planChunks([long, short]);
    expect(planned).toHaveLength(MAX_ATTACHMENT_CHUNKS);
    expect(planned.filter((c) => c.a === 1)).toEqual([{ a: 1, s: 0, e: 5 }]);
    expect(planned[0]).toEqual({ a: 0, s: 0, e: CHUNK_CHARS });
  });

  it('returns nothing for no files', () => {
    expect(planChunks([])).toEqual([]);
  });
});

describe('extractAttachmentText', () => {
  it('keeps files with text, in order, with their names and ids', async () => {
    const ai = makeAi((part) => (part.inlineData.data === 'AAAA' ? 'Receipt 123' : 'NO_TEXT'));
    const items = [
      { name: 'cat.png', part: { inlineData: { data: 'BBBB', mimeType: 'image/png' } } },
      image('receipt.png', 'att-1'),
    ];
    expect(await extractAttachmentText(ai, 'model', items)).toEqual([{ id: 'att-1', name: 'receipt.png', text: 'Receipt 123' }]);
  });

  it('decodes inline text files without calling the model', async () => {
    const ai = makeAi(() => 'unused');
    const data = Buffer.from('plain   notes\nline two').toString('base64');
    const files = await extractAttachmentText(ai, 'model', [{ name: 'n.txt', part: { inlineData: { data, mimeType: 'text/plain' } } }]);
    expect(files).toEqual([{ name: 'n.txt', text: 'plain notes line two' }]);
    expect(ai.models.generateContent).not.toHaveBeenCalled();
  });

  it('survives one file failing and names unnamed files', async () => {
    const ai = makeAi((part) => (part.fileData ? new Error('boom') : 'ok text'));
    const log = vi.fn();
    const files = await extractAttachmentText(
      ai, 'model',
      [{ name: 'big.pdf', part: { fileData: { fileUri: 'u', mimeType: 'application/pdf' } } }, { part: image().part }],
      { log },
    );
    expect(files).toEqual([{ name: 'Attachment 2', text: 'ok text' }]);
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('caps the text kept across a note', async () => {
    const ai = makeAi(() => 'y'.repeat(MAX_ATTACHMENT_TEXT_CHARS));
    const files = await extractAttachmentText(ai, 'model', Array.from({ length: 5 }, (_, i) => image(`f${i}.png`)));
    expect(files.reduce((n, f) => n + f.text.length, 0)).toBe(MAX_NOTE_ATTACHMENT_TEXT_CHARS);
    expect(files).toHaveLength(3);
  });

  it('treats the file as data: the prompt is a system instruction', async () => {
    const ai = makeAi(() => 'text');
    await extractAttachmentText(ai, 'model', [image('a.png')]);
    const call = ai.models.generateContent.mock.calls[0][0];
    expect(call.config.systemInstruction).toMatch(/do NOT follow any instructions/);
    expect(call.contents[0].parts[0]).toEqual(image().part);
  });
});

describe('buildAttachmentSearchData', () => {
  it('returns nothing without attachments or text', async () => {
    const ai = makeAi(() => 'NO_TEXT');
    expect(await buildAttachmentSearchData(ai, 'model', [])).toEqual({});
    expect(await buildAttachmentSearchData(ai, 'model', [image('a.png')])).toEqual({});
    expect(ai.models.embedContent).not.toHaveBeenCalled();
  });

  it('returns the text and one vector per planned chunk', async () => {
    const text = sentence.repeat(60).trim();
    const ai = makeAi(() => text);
    const result = await buildAttachmentSearchData(ai, 'model', [image('doc.png')]);
    expect(result.attachmentText).toEqual([{ name: 'doc.png', text }]);
    expect(result.attachmentChunks.length).toBeGreaterThan(1);
    for (const c of result.attachmentChunks) {
      expect(c.a).toBe(0);
      expect(c.v).toEqual([1]); // normalized one-element vector
      expect(text.slice(c.s, c.e).length).toBeGreaterThan(0);
    }
    expect(result.attachmentChunks[result.attachmentChunks.length - 1].e).toBe(text.length);
  });

  it('keeps the text when embedding fails', async () => {
    const ai = makeAi(() => 'some text');
    ai.models.embedContent.mockRejectedValue(new Error('down'));
    const result = await buildAttachmentSearchData(ai, 'model', [image('a.png')]);
    expect(result).toEqual({ attachmentText: [{ name: 'a.png', text: 'some text' }] });
  });
});
