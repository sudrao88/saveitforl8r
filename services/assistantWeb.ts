/**
 * assistantWeb.ts
 *
 * The assistant's web_search tool: ask the server to run one Google search
 * (a Gemini call grounded with Google Search) and report what it found.
 */
import { AssistantToolCall, AssistantToolResult } from '../utils/assistantTools';
import { AssistantCancelledError, postAssistant } from './assistantApi';

type WebSearchCall = Extract<AssistantToolCall, { tool: 'web_search' }>;

/** A web page an answer relies on. */
export interface WebSource {
  title: string;
  url: string;
}

export interface WebSearchOutcome {
  result: AssistantToolResult;
  /** Pages behind the report, keyed by the ID the model cites (e.g. "W2"). */
  sources: Map<string, WebSource>;
  /** The searches Google ran, shown as "search for this" links. */
  queries: string[];
}

interface WebSearchResponse {
  text: string;
  sources?: WebSource[];
  queries?: string[];
}

// One grounded Gemini call (with a fallback); the hosting layer cuts requests off at 60s.
const WEB_TIMEOUT_MS = 56_000;

/** Only https links are ever shown or opened. */
export const isSafeWebUrl = (url: unknown): url is string => {
  if (typeof url !== 'string') return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

interface WebSearchOptions {
  signal?: AbortSignal;
  today?: string;
  /** Number of the first source, so IDs stay unique across searches in one question. */
  firstSourceNumber?: number;
}

/**
 * Run one web_search call. Always resolves (a failed search is reported to
 * the model as text) unless the user cancels.
 */
export const searchWeb = async (
  call: WebSearchCall,
  { signal, today, firstSourceNumber = 1 }: WebSearchOptions = {},
): Promise<WebSearchOutcome> => {
  const args = JSON.stringify(call.query);
  const sources = new Map<string, WebSource>();
  try {
    const response = await postAssistant<WebSearchResponse>(
      '/api/assistant/web', { query: call.query, today }, WEB_TIMEOUT_MS, signal,
    );
    (response.sources || [])
      .filter(s => s && isSafeWebUrl(s.url) && typeof s.title === 'string')
      .forEach((s, i) => sources.set(`W${firstSourceNumber + i}`, { title: s.title || new URL(s.url).hostname, url: s.url }));
    const listing = Array.from(sources, ([id, s]) => `[${id}] ${s.title}`).join('\n');
    return {
      result: {
        tool: 'web_search',
        args,
        result: `FROM THE WEB (not from the user's notes):\n${response.text}${listing ? `\n\nWEB SOURCES:\n${listing}` : ''}`,
      },
      sources,
      queries: (response.queries || []).filter(q => typeof q === 'string' && !!q),
    };
  } catch (e) {
    if (e instanceof AssistantCancelledError) throw e;
    console.warn('[Assistant] Web search failed', e);
    return {
      result: { tool: 'web_search', args, result: 'The web search failed. Answer without it and say that you could not check the web.' },
      sources,
      queries: [],
    };
  }
};
