import { EMBEDDING_MODEL_ID, Memory } from '../types';
import { dot } from '../services/relatedMemories';
import { ATTACHMENT_FIELD_WEIGHTS, buildKeywordIndex, FIELD_WEIGHTS, KeywordIndex, tokenize } from './keywordMatching';
import { noteVector } from './momentMatching';

/**
 * Hybrid note search: keyword (BM25) + semantic (embedding similarity).
 *
 * Keyword: the query is tokenized with the same tokenizer as Moments (accents
 * stripped, plurals stemmed). Each query term matches a note's token exactly,
 * or as a prefix (so results appear while a word is still being typed) at a
 * discount. Terms are scored with BM25 over field-weighted frequencies —
 * title/tag hits count more than body hits, rarer words count more.
 *
 * Semantic: the query is embedded server-side by the same model as the notes
 * (gemini-embedding-2), and each note's synced vector is compared locally.
 * Attachments are searched too: their extracted text and file names are
 * keyword fields, and each embedded passage of that text is compared with the
 * query, so a note counts as close as its best passage.
 * Short-query-vs-note similarities sit in a narrow band that moves from query
 * to query, so the cutoff is relative to the best match, with an absolute
 * floor.
 *
 * The two rankings are combined with reciprocal rank fusion. A note's keyword
 * contribution is scaled by the share of query terms it contains, so a note
 * matching every word outranks one that only shares a common word.
 *
 * Pure and deterministic: no DOM, network or storage access.
 */

/** Words that carry no meaning on their own in a search query. */
const STOP_WORDS = new Set([
  'a', 'an', 'and', 'the', 'of', 'in', 'on', 'at', 'for', 'to', 'with', 'from', 'by', 'about',
  'my', 'our', 'or', 'is', 'are', 'was', 'were', 'it', 'that', 'this', 'what', 'where', 'when',
  'which', 'who', 'how', 'i', 'me', 'do', 'did', 'does', 'any', 'some',
]);

// BM25 parameters (standard values).
const K1 = 1.2;
const B = 0.75;

/** Prefix hits count this much of an exact hit. */
export const PREFIX_WEIGHT = 0.6;
/** Shortest term that also matches as a prefix (one letter matches everything). */
export const MIN_PREFIX_LENGTH = 2;

/** Notes below this cosine similarity to the query are never semantic hits. */
export const SEARCH_MIN_SIMILARITY = 0.4;
/** Semantic hits more than this far below the best match are dropped. */
export const SEARCH_RELATIVE_MARGIN = 0.12;
/** Upper bound on semantic-only hits, so a vague query can't list everything. */
export const MAX_SEMANTIC_HITS = 30;

/** Reciprocal rank fusion constant (the standard 60). */
export const RRF_K = 60;

export const MAX_SEARCH_RESULTS = 100;

/** Mirrors the server's MAX_EMBED_TEXT_LENGTH comfortably. */
export const MAX_QUERY_LENGTH = 500;

export interface SearchResult {
  id: string;
  score: number;
  /** Share of query terms the note contains (0 when it matched only by meaning). */
  keywordCoverage: number;
  /** Cosine similarity to the query, when a query vector was available. */
  similarity?: number;
  /** Set when an attachment passage, not the note itself, was the closest match by meaning. */
  attachmentPassage?: AttachmentPassage;
}

/** A passage of one attachment's extracted text. */
export interface AttachmentPassage {
  /** Index into enrichment.attachmentText. */
  attachment: number;
  start: number;
  end: number;
}

/**
 * Query terms for keyword matching. Stop words are dropped unless the query is
 * nothing but stop words. Duplicates are removed.
 */
export const queryTerms = (query: string): string[] => {
  const tokens = Array.from(new Set(tokenize(query.slice(0, MAX_QUERY_LENGTH))));
  const meaningful = tokens.filter(t => !STOP_WORDS.has(t));
  return meaningful.length > 0 ? meaningful : tokens;
};

/** Field-weighted exact and prefix frequencies of one term in one note. */
const termFrequency = (doc: KeywordIndex['docs'][number], term: string, allowPrefix: boolean): number => {
  if (!allowPrefix && !doc.tokenSet.has(term) && !doc.attachmentTokenSet.has(term)) return 0;
  let tf = 0;
  const count = (tokens: string[], w: number) => {
    for (const t of tokens) {
      if (t === term) tf += w;
      else if (allowPrefix && t.startsWith(term)) tf += w * PREFIX_WEIGHT;
    }
  };
  for (const f of doc.fields) count(f.tokens, FIELD_WEIGHTS[f.name]);
  for (const f of doc.attachmentFields) count(f.tokens, ATTACHMENT_FIELD_WEIGHTS[f.name]);
  return tf;
};

export interface KeywordSearchHit {
  id: string;
  score: number;
  coverage: number;
}

/** BM25 keyword search. Returns notes containing at least one query term. */
export const keywordSearch = (index: KeywordIndex, terms: string[]): KeywordSearchHit[] => {
  const N = index.docs.length;
  if (N === 0 || terms.length === 0) return [];

  const allowPrefix = terms.map(t => t.length >= MIN_PREFIX_LENGTH);
  const tf = index.docs.map(d => terms.map((t, i) => termFrequency(d, t, allowPrefix[i])));
  const idf = terms.map((_, ti) => {
    let df = 0;
    for (const row of tf) if (row[ti] > 0) df++;
    return Math.log(1 + (N - df + 0.5) / (df + 0.5));
  });

  const hits: KeywordSearchHit[] = [];
  index.docs.forEach((doc, di) => {
    const norm = K1 * (1 - B + (B * doc.length) / (index.avgLength || 1));
    let score = 0;
    let matched = 0;
    terms.forEach((_, ti) => {
      const f = tf[di][ti];
      if (f === 0) return;
      matched++;
      score += idf[ti] * ((f * (K1 + 1)) / (f + norm));
    });
    if (matched > 0) hits.push({ id: doc.id, score, coverage: matched / terms.length });
  });

  hits.sort((a, b) => b.coverage - a.coverage || b.score - a.score || (a.id < b.id ? -1 : 1));
  return hits;
};

export interface SemanticSearchHit {
  id: string;
  similarity: number;
  /** The attachment passage that produced `similarity`, when it beat the note's own vector. */
  attachmentPassage?: AttachmentPassage;
}

/**
 * A note's embedded attachment passages that are safe to compare with a query
 * vector. Passage vectors are produced together with the note vector, so they
 * are only trusted while the note's embedding model is the current one.
 */
const attachmentChunks = (m: Memory) => {
  const e = m.enrichment;
  if (!e || e.embeddingModel !== EMBEDDING_MODEL_ID) return [];
  const chunks = e.attachmentChunks;
  const files = e.attachmentText;
  if (!Array.isArray(chunks) || !Array.isArray(files)) return [];
  return chunks.filter(
    c => c && Array.isArray(c.v) && typeof files[c.a]?.text === 'string' &&
      Number.isInteger(c.s) && Number.isInteger(c.e) && c.s >= 0 && c.e > c.s,
  );
};

/**
 * Notes close to the query vector, best first. A note is as close as the
 * nearest of its own vector and its attachment passages.
 */
export const semanticSearch = (memories: Memory[], queryVector: number[]): SemanticSearchHit[] => {
  const scored: SemanticSearchHit[] = [];
  for (const m of memories) {
    let similarity = -Infinity;
    let attachmentPassage: AttachmentPassage | undefined;
    const v = noteVector(m);
    if (v && v.length === queryVector.length) similarity = dot(queryVector, v);
    for (const c of attachmentChunks(m)) {
      if (c.v.length !== queryVector.length) continue;
      const s = dot(queryVector, c.v);
      if (s > similarity) {
        similarity = s;
        attachmentPassage = { attachment: c.a, start: c.s, end: c.e };
      }
    }
    if (similarity >= SEARCH_MIN_SIMILARITY) {
      scored.push(attachmentPassage ? { id: m.id, similarity, attachmentPassage } : { id: m.id, similarity });
    }
  }
  if (scored.length === 0) return [];
  scored.sort((a, b) => b.similarity - a.similarity || (a.id < b.id ? -1 : 1));
  const cutoff = scored[0].similarity - SEARCH_RELATIVE_MARGIN;
  return scored.filter(s => s.similarity >= cutoff).slice(0, MAX_SEMANTIC_HITS);
};

/**
 * Search notes by keyword, and by meaning when a query vector is given.
 * Pass the same `memories` array between calls to reuse its keyword index.
 */
export const searchNotes = (
  memories: Memory[],
  query: string,
  queryVector?: number[] | null,
): SearchResult[] => {
  const live = memories.filter(m => !m.isDeleted);
  const terms = queryTerms(query);
  if (terms.length === 0) return [];

  const keyword = keywordSearch(cachedIndex(live), terms);
  const semantic = queryVector && queryVector.length > 0 ? semanticSearch(live, queryVector) : [];

  const results = new Map<string, SearchResult>();
  const entry = (id: string): SearchResult => {
    let r = results.get(id);
    if (!r) {
      r = { id, score: 0, keywordCoverage: 0 };
      results.set(id, r);
    }
    return r;
  };

  keyword.forEach((hit, rank) => {
    const r = entry(hit.id);
    r.keywordCoverage = hit.coverage;
    r.score += hit.coverage / (RRF_K + rank + 1);
  });
  semantic.forEach((hit, rank) => {
    const r = entry(hit.id);
    r.similarity = hit.similarity;
    if (hit.attachmentPassage) r.attachmentPassage = hit.attachmentPassage;
    r.score += 1 / (RRF_K + rank + 1);
  });

  return Array.from(results.values())
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, MAX_SEARCH_RESULTS);
};

// One index per notes array: typing re-scores without re-tokenizing notes
// (buildKeywordIndex also caches each note's tokens by object identity).
let lastInput: Memory[] | null = null;
let lastIndex: KeywordIndex | null = null;
const cachedIndex = (live: Memory[]): KeywordIndex => {
  if (lastInput && lastIndex && sameNotes(lastInput, live)) return lastIndex;
  lastInput = live;
  lastIndex = buildKeywordIndex(live);
  return lastIndex;
};
const sameNotes = (a: Memory[], b: Memory[]): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

const plainText = (html: string): string =>
  (html || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * A short excerpt of `text` around the first word matching a query term, so a
 * hit deep inside a long note shows why it matched. Falls back to the start.
 */
export const excerptAround = (text: string, terms: string[], maxLength = 160): string => {
  const plain = plainText(text);
  if (plain.length <= maxLength) return plain;
  const words = plain.split(' ');
  let charPos = 0;
  let hitPos = -1;
  for (const w of words) {
    const t = tokenize(w)[0];
    if (t && terms.some(term => t === term || (term.length >= MIN_PREFIX_LENGTH && t.startsWith(term)))) {
      hitPos = charPos;
      break;
    }
    charPos += w.length + 1;
  }
  if (hitPos < 0) return `${plain.slice(0, maxLength).trimEnd()}…`;
  const start = Math.max(0, hitPos - Math.floor(maxLength / 3));
  const end = Math.min(plain.length, start + maxLength);
  return `${start > 0 ? '…' : ''}${plain.slice(start, end).trim()}${end < plain.length ? '…' : ''}`;
};

/** True when a displayed word matches one of the query terms (for highlighting). */
export const wordMatchesTerms = (word: string, terms: string[]): boolean => {
  const t = tokenize(word)[0];
  if (!t) return false;
  return terms.some(term => t === term || (term.length >= MIN_PREFIX_LENGTH && t.startsWith(term)));
};

export interface AttachmentSnippet {
  /** File the text comes from. */
  name: string;
  /** A short excerpt of the file's text; empty when only the file name matched. */
  excerpt: string;
}

/** True when any word of `value` matches one of the query terms. */
export const textMatchesTerms = (value: string, terms: string[]): boolean =>
  value.split(/[^\p{L}\p{N}]+/u).some(w => w && wordMatchesTerms(w, terms));

const setHasTerm = (tokens: Set<string>, term: string): boolean => {
  if (tokens.has(term)) return true;
  if (term.length < MIN_PREFIX_LENGTH) return false;
  for (const t of tokens) if (t.startsWith(term)) return true;
  return false;
};

/**
 * Why a note matched through an attachment: the first file whose text (or
 * name) contains a query word, else the passage that was closest in meaning.
 * Null when the note has no attachment match to show.
 */
export const attachmentSnippet = (
  m: Memory,
  terms: string[],
  passage?: AttachmentPassage,
  maxLength = 160,
): AttachmentSnippet | null => {
  const files = Array.isArray(m.enrichment?.attachmentText) ? m.enrichment!.attachmentText! : [];
  const doc = buildKeywordIndex([m]).docs[0];

  if (doc && terms.some(t => setHasTerm(doc.attachmentTokenSet, t))) {
    for (const f of files) {
      if (!f || typeof f.text !== 'string') continue;
      const excerpt = excerptAround(f.text, terms, maxLength);
      if (textMatchesTerms(excerpt, terms)) return { name: f.name || 'Attachment', excerpt };
    }
    const named = [...(m.attachments || []).map(a => a?.name), ...files.map(f => f?.name)]
      .find(n => typeof n === 'string' && textMatchesTerms(n, terms));
    if (named) return { name: named, excerpt: '' };
  }

  if (passage) {
    const f = files[passage.attachment];
    if (f && typeof f.text === 'string') {
      const text = f.text.slice(passage.start, passage.end).trim();
      if (text) {
        return {
          name: f.name || 'Attachment',
          excerpt: text.length > maxLength ? `${text.slice(0, maxLength).trimEnd()}…` : text,
        };
      }
    }
  }
  return null;
};
