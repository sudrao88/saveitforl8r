/**
 * assistantService.ts
 *
 * Runs one question through the notes assistant.
 *
 * The loop is driven from the device because the notes live here: the server
 * (a stateless Gemini proxy) decides each step, asking for more through
 * read-only tools or giving the final answer, and this module runs those tools
 * (note tools locally; attachments and web searches through their endpoints).
 * Only the note text a tool returns is sent to the server.
 *
 * Nothing here writes: an answer may carry a note draft, which is saved only
 * when the user approves it in the panel.
 */
import { Memory } from '../types';
import { embedTexts } from './geminiService';
import { AssistantCancelledError, postAssistant } from './assistantApi';
import { readAttachment } from './assistantAttachments';
import { searchWeb, WebSource } from './assistantWeb';
import { AssistantNoteDraft } from '../utils/assistantNote';
import {
  AssistantToolCall,
  AssistantToolResult,
  appendToolResult,
  describeToolCall,
  localDate,
  runAssistantTool,
} from '../utils/assistantTools';

/** Mirrors MAX_ASSISTANT_STEPS in server/lib/assistant.js. */
export const MAX_ASSISTANT_STEPS = 4;
/** Mirrors the server's history limits (server/middleware/validation.js). */
export const MAX_HISTORY_TURNS = 12;
export const MAX_TURN_LENGTH = 6000;
export const MAX_QUESTION_LENGTH = 2000;
/** Notes cited by the previous answer that are re-read for a follow-up. */
const MAX_FOLLOW_UP_NOTES = 3;
/** Files opened per question; each one is a slow round trip. */
export const MAX_ATTACHMENT_READS = 3;
/** Web searches per question; each one is a slow round trip. */
export const MAX_WEB_SEARCHES = 2;
/** Web pages listed under one answer. */
export const MAX_WEB_SOURCES_SHOWN = 6;
// Each step is one Gemini call; the hosting layer cuts requests off at 60s.
const STEP_TIMEOUT_MS = 55_000;

export interface AssistantTurn {
  role: 'user' | 'model';
  text: string;
}

export interface AssistantAnswer {
  /** What the notes say. */
  answer: string;
  /** Additions from the web or the model's general knowledge, shown separately. */
  beyondNotes: string;
  /** IDs of the notes the answer relies on (only notes that exist). */
  sourceIds: string[];
  /** Web pages `beyondNotes` relies on. */
  webSources: WebSource[];
  /** The Google searches that were run for this answer. */
  webQueries: string[];
  /** A note the assistant offers to save; the user decides. */
  noteDraft?: AssistantNoteDraft;
}

type StepResponse =
  | { type: 'tools'; calls: AssistantToolCall[] }
  | {
      type: 'answer';
      answer: string;
      beyondNotes?: string;
      sources?: string[];
      webSources?: string[];
      noteDraft?: { content?: string; tags?: string[] };
    };

interface StepRequest {
  question: string;
  history: AssistantTurn[];
  toolResults: AssistantToolResult[];
  step: number;
  context: { today: string; noteCount: number };
}

export { AssistantCancelledError };

const postStep = (body: StepRequest, signal?: AbortSignal): Promise<StepResponse> =>
  postAssistant<StepResponse>('/api/assistant/step', body, STEP_TIMEOUT_MS, signal);

const todayLabel = (now: Date): string =>
  `${localDate(now.getTime())} (${now.toLocaleDateString('en-US', { weekday: 'long' })})`;

/** Complete user → model exchanges only, newest last, within the server's limits. */
export const buildHistory = (turns: AssistantTurn[]): AssistantTurn[] => {
  const pairs: AssistantTurn[] = [];
  let pendingUser: AssistantTurn | null = null;
  for (const turn of turns) {
    if (!turn.text) continue;
    if (turn.role === 'user') {
      pendingUser = turn;
    } else if (pendingUser) {
      pairs.push(pendingUser, turn);
      pendingUser = null;
    }
  }
  return pairs
    .slice(-MAX_HISTORY_TURNS)
    .map(t => ({ role: t.role, text: t.text.slice(0, MAX_TURN_LENGTH) }));
};

export interface RunAssistantOptions {
  question: string;
  /** Earlier turns of this conversation, oldest first. */
  history: AssistantTurn[];
  memories: Memory[];
  /** Notes cited by the previous answer; re-read so follow-ups have context. */
  previousSourceIds?: string[];
  onStatus?: (status: string) => void;
  signal?: AbortSignal;
  now?: Date;
}

/**
 * Answer one question. Throws AssistantCancelledError when `signal` aborts,
 * or the underlying error when a step fails.
 */
export const runAssistantTurn = async ({
  question,
  history,
  memories,
  previousSourceIds = [],
  onStatus,
  signal,
  now = new Date(),
}: RunAssistantOptions): Promise<AssistantAnswer> => {
  const ask = question.trim().slice(0, MAX_QUESTION_LENGTH);
  const live = memories.filter(m => !m.isDeleted && !m.isDeleting);
  const liveIds = new Set(live.map(m => m.id));
  const throwIfCancelled = () => {
    if (signal?.aborted) throw new AssistantCancelledError();
  };

  let results: AssistantToolResult[] = [];
  let attachmentReads = 0;
  let webSearches = 0;
  const webSources = new Map<string, WebSource>();
  const webQueries: string[] = [];

  // Seed the first step with a search for the question itself, so most
  // questions are answered in a single model call.
  onStatus?.('Searching your notes…');
  let queryVector: number[] | undefined;
  try {
    [queryVector] = await embedTexts([ask.slice(0, 500)]);
  } catch (e) {
    console.warn('[Assistant] Query embedding failed, using keyword search only', e);
  }
  throwIfCancelled();
  results = appendToolResult(results, runAssistantTool({ tool: 'search_notes', query: ask.slice(0, 500), queryVector }, live));

  const followUpIds = previousSourceIds.filter(id => liveIds.has(id)).slice(0, MAX_FOLLOW_UP_NOTES);
  if (followUpIds.length > 0) {
    results = appendToolResult(results, runAssistantTool({ tool: 'get_notes', ids: followUpIds }, live));
  }

  const today = todayLabel(now);
  const request = {
    question: ask,
    history: buildHistory(history),
    context: { today, noteCount: live.length },
  };

  for (let step = 1; step <= MAX_ASSISTANT_STEPS; step++) {
    onStatus?.(step === 1 ? 'Thinking…' : 'Putting it together…');
    const response = await postStep({ ...request, toolResults: results, step }, signal);
    throwIfCancelled();

    if (response.type === 'answer') {
      const beyondNotes = response.beyondNotes || '';
      // The pages the model cites; if it ran a search but cited nothing for
      // what it says beyond the notes, credit everything the search returned.
      let cited = Array.from(new Set(response.webSources || []))
        .map(id => webSources.get(id))
        .filter((s): s is WebSource => !!s);
      if (cited.length === 0 && beyondNotes) cited = Array.from(webSources.values());
      const draftContent = typeof response.noteDraft?.content === 'string' ? response.noteDraft.content.trim() : '';
      return {
        answer: response.answer || '',
        beyondNotes,
        sourceIds: Array.from(new Set(response.sources || [])).filter(id => liveIds.has(id)),
        webSources: cited.slice(0, MAX_WEB_SOURCES_SHOWN),
        webQueries: cited.length > 0 ? webQueries.slice(0, 3) : [],
        ...(draftContent
          ? {
              noteDraft: {
                content: draftContent,
                tags: (response.noteDraft?.tags || []).filter(t => typeof t === 'string' && !!t),
              },
            }
          : {}),
      };
    }

    for (const call of response.calls || []) {
      onStatus?.(describeToolCall(call));
      if (call.tool === 'web_search') {
        if (webSearches >= MAX_WEB_SEARCHES) {
          results = appendToolResult(results, {
            tool: 'web_search',
            args: JSON.stringify(call.query),
            result: 'No more web searches can be run for this question. Answer with what you have.',
          });
          continue;
        }
        webSearches++;
        const found = await searchWeb(call, { signal, today, firstSourceNumber: webSources.size + 1 });
        throwIfCancelled();
        results = appendToolResult(results, found.result);
        found.sources.forEach((source, id) => webSources.set(id, source));
        for (const q of found.queries) if (!webQueries.includes(q)) webQueries.push(q);
      } else if (call.tool !== 'read_attachment') {
        results = appendToolResult(results, runAssistantTool(call, live));
      } else if (attachmentReads >= MAX_ATTACHMENT_READS) {
        results = appendToolResult(results, {
          tool: 'read_attachment',
          args: `${call.noteId}, ${JSON.stringify((call.attachment || "").slice(0, 200))}`,
          result: 'No more files can be opened for this question. Answer with what you have.',
        });
      } else {
        attachmentReads++;
        results = appendToolResult(results, await readAttachment(call, live, { signal, onStatus }));
        throwIfCancelled();
      }
    }
  }

  // The server always answers on the last step; this is a safety net.
  throw new Error('The assistant did not produce an answer');
};
