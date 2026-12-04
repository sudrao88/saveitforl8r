import { describe, it, expect } from 'vitest';
import { Memory, EMBEDDING_MODEL_ID } from '../types';
import { attachmentSnippet, excerptAround, queryTerms, searchNotes, SEARCH_MIN_SIMILARITY } from './noteSearch';
import { buildKeywordIndex } from './keywordMatching';

const unit = (v: number[]): number[] => {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return v.map(x => x / n);
};

const note = (
  id: string,
  fields: { title?: string; tags?: string[]; summary?: string; content?: string; vector?: number[]; deleted?: boolean },
): Memory => ({
  id,
  content: fields.content || '',
  timestamp: 0,
  tags: [],
  isDeleted: fields.deleted,
  enrichment: {
    summary: fields.summary || '',
    suggestedTags: fields.tags || [],
    ...(fields.title ? { entityContext: { type: 'Other', title: fields.title } } : {}),
    ...(fields.vector ? { embedding: unit(fields.vector), embeddingModel: EMBEDDING_MODEL_ID } : {}),
  } as Memory['enrichment'],
});

describe('queryTerms', () => {
  it('drops stop words and duplicates, stems plurals', () => {
    expect(queryTerms('the best Cafes in the city cafes')).toEqual(['best', 'cafe', 'city']);
  });

  it('keeps stop words when the query has nothing else', () => {
    expect(queryTerms('the')).toEqual(['the']);
  });
});

describe('searchNotes — keyword', () => {
  const notes = [
    note('title', { title: 'Blue Tokai Coffee', summary: 'Roastery in Bengaluru' }),
    note('body', { content: 'Met a friend for coffee after work, then went home and cooked dinner for everyone.' }),
    note('both', { title: 'Coffee in Bangalore', content: 'Third Wave Coffee, Indiranagar' }),
    note('none', { title: 'Vibram shoes' }),
    note('gone', { title: 'Coffee grinder', deleted: true }),
  ];

  it('returns notes containing the term, title hits above body hits', () => {
    const ids = searchNotes(notes, 'coffee').map(r => r.id);
    expect(ids).not.toContain('none');
    expect(ids.indexOf('title')).toBeLessThan(ids.indexOf('body'));
  });

  it('skips deleted notes', () => {
    expect(searchNotes(notes, 'grinder')).toEqual([]);
  });

  it('ranks notes matching every term first', () => {
    const results = searchNotes(notes, 'coffee bangalore');
    expect(results[0].id).toBe('both');
    expect(results[0].keywordCoverage).toBe(1);
  });

  it('matches a word that is still being typed', () => {
    expect(searchNotes(notes, 'coff').map(r => r.id)).toContain('title');
    expect(searchNotes(notes, 'vibr').map(r => r.id)).toEqual(['none']);
  });

  it('returns nothing for an empty query', () => {
    expect(searchNotes(notes, '   ')).toEqual([]);
  });
});

describe('searchNotes — semantic', () => {
  const notes = [
    note('espresso', { title: 'Espresso bar', vector: [1, 0.1, 0] }),
    note('latte', { title: 'Latte art class', vector: [0.9, 0.3, 0] }),
    note('shoes', { title: 'Running shoes', vector: [0, 0, 1] }),
    note('no-vector', { title: 'Coffee beans' }),
  ];
  const coffeeQuery = unit([1, 0.2, 0]);

  it('finds notes by meaning even without a shared word', () => {
    const ids = searchNotes(notes, 'caffeine', coffeeQuery).map(r => r.id);
    expect(ids).toEqual(expect.arrayContaining(['espresso', 'latte']));
    expect(ids).not.toContain('shoes');
  });

  it('merges keyword and semantic hits', () => {
    const ids = searchNotes(notes, 'coffee', coffeeQuery).map(r => r.id);
    expect(ids).toEqual(expect.arrayContaining(['espresso', 'latte', 'no-vector']));
  });

  it('ranks a note matching both ways above one matching only by meaning', () => {
    const results = searchNotes(notes, 'espresso', coffeeQuery);
    expect(results[0].id).toBe('espresso');
    expect(results[0].similarity).toBeGreaterThan(SEARCH_MIN_SIMILARITY);
  });

  it('ignores vectors from another embedding model', () => {
    const stale = note('stale', { title: 'Cold brew', vector: [1, 0.2, 0] });
    stale.enrichment!.embeddingModel = 'old-model';
    expect(searchNotes([stale], 'caffeine', coffeeQuery)).toEqual([]);
  });
});

describe('excerptAround', () => {
  it('centres the excerpt on the first matching word', () => {
    const long = `${'filler words here. '.repeat(30)}The secret ingredient is cardamom. ${'more filler. '.repeat(30)}`;
    const excerpt = excerptAround(long, ['cardamom'], 80);
    expect(excerpt).toContain('cardamom');
    expect(excerpt.startsWith('…')).toBe(true);
  });

  it('returns short text unchanged and strips HTML', () => {
    expect(excerptAround('<p>Hello <b>world</b></p>', ['world'])).toBe('Hello world');
  });
});

describe('searchNotes — attachments', () => {
  const withFile = (id: string, opts: {
    title?: string; vector?: number[]; fileName?: string; text?: string; chunkVector?: number[]; model?: string;
  }): Memory => {
    const m = note(id, { title: opts.title, vector: opts.vector });
    const text = opts.text || '';
    m.attachments = opts.fileName ? [{ id: 'a1', type: 'file', mimeType: 'application/pdf', data: '', name: opts.fileName }] : [];
    m.enrichment = {
      ...m.enrichment!,
      embeddingModel: opts.model ?? EMBEDDING_MODEL_ID,
      ...(text ? { attachmentText: [{ name: opts.fileName || 'scan.pdf', text }] } : {}),
      ...(opts.chunkVector ? { attachmentChunks: [{ a: 0, s: 0, e: text.length, v: unit(opts.chunkVector) }] } : {}),
    };
    return m;
  };

  it('finds a word that appears only inside an attachment', () => {
    const notes = [
      withFile('invoice', { title: 'Plumber visit', text: 'Invoice INV20417 for pipe repair, total 4200' }),
      note('other', { title: 'Plumbing tips' }),
    ];
    expect(searchNotes(notes, 'inv20417').map(r => r.id)).toEqual(['invoice']);
  });

  it('finds a note by its attachment file name', () => {
    const notes = [withFile('lease', { title: 'Flat paperwork', fileName: 'rental-agreement.pdf' }), note('x', { title: 'Groceries' })];
    expect(searchNotes(notes, 'rental agreement').map(r => r.id)).toEqual(['lease']);
  });

  it('ranks a hit in the note itself above the same hit inside an attachment', () => {
    const notes = [
      withFile('file', { title: 'Scanned letter', text: 'Regarding your warranty claim for the dishwasher' }),
      note('own', { title: 'Dishwasher warranty' }),
    ];
    expect(searchNotes(notes, 'warranty').map(r => r.id)).toEqual(['own', 'file']);
  });

  it('matches by meaning through an attachment passage and reports it', () => {
    const notes = [
      withFile('doc', { title: 'Scan', vector: [0, 1, 0], text: 'Coverage for water damage is excluded.', chunkVector: [1, 0, 0] }),
      note('far', { title: 'Recipe', vector: [0, 0, 1] }),
    ];
    const results = searchNotes(notes, 'insurance', [1, 0, 0]);
    expect(results.map(r => r.id)).toEqual(['doc']);
    expect(results[0].attachmentPassage).toEqual({ attachment: 0, start: 0, end: 38 });
  });

  it('does not report a passage when the note itself is the closer match', () => {
    const notes = [withFile('doc', { title: 'Scan', vector: [1, 0, 0], text: 'Some text here.', chunkVector: unit([1, 1, 0]) })];
    expect(searchNotes(notes, 'insurance', [1, 0, 0])[0].attachmentPassage).toBeUndefined();
  });

  it('ignores passage vectors from another embedding model', () => {
    const notes = [withFile('doc', { title: 'Scan', text: 'Some text here.', chunkVector: [1, 0, 0], model: 'old-model' })];
    expect(searchNotes(notes, 'insurance', [1, 0, 0])).toEqual([]);
  });

  it('keeps attachment text out of moment keyword matching', () => {
    const m = withFile('doc', { title: 'Scan', text: 'espresso machine manual' });
    const doc = buildKeywordIndex([m]).docs[0];
    expect(doc.tokenSet.has('espresso')).toBe(false);
    expect(doc.attachmentTokenSet.has('espresso')).toBe(true);
  });

  describe('attachmentSnippet', () => {
    const long = `${'Lorem ipsum dolor sit amet. '.repeat(20)}The policy number is PN88231 as agreed. ${'Trailing words here. '.repeat(20)}`;
    const m = withFile('doc', { title: 'Scan', fileName: 'policy.pdf', text: long });

    it('excerpts the file around the matching word', () => {
      const s = attachmentSnippet(m, queryTerms('pn88231'));
      expect(s?.name).toBe('policy.pdf');
      expect(s?.excerpt).toContain('PN88231');
      expect(s!.excerpt.length).toBeLessThan(170);
    });

    it('names the file when only its name matches', () => {
      const named = withFile('n', { title: 'Scan', fileName: 'tenancy.pdf', text: 'Nothing relevant in here.' });
      expect(attachmentSnippet(named, queryTerms('tenancy'))).toEqual({ name: 'tenancy.pdf', excerpt: '' });
    });

    it('falls back to the passage closest in meaning', () => {
      const s = attachmentSnippet(m, queryTerms('insurance'), { attachment: 0, start: 560, end: 600 });
      expect(s).toEqual({ name: 'policy.pdf', excerpt: long.slice(560, 600).trim() });
    });

    it('is null when no attachment matched', () => {
      expect(attachmentSnippet(m, queryTerms('insurance'))).toBeNull();
      expect(attachmentSnippet(note('plain', { title: 'Hi' }), queryTerms('hi'))).toBeNull();
    });
  });
});
