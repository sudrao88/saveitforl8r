import { useCallback, useEffect, useRef, useState } from 'react';
import { Memory } from '../types';
import {
  AssistantCancelledError,
  AssistantTurn,
  runAssistantTurn,
} from '../services/assistantService';
import { AssistantMessage, loadConversation, saveConversation } from '../services/assistantStore';
import { draftToHtml } from '../utils/assistantNote';

const ERROR_TEXT = "Sorry, I couldn't answer that. Check your connection and try again.";
const RATE_LIMIT_TEXT = "You're asking faster than I can keep up. Give it a minute and try again.";

const newId = (): string =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/** What the model is told about a draft it offered in an earlier turn. */
const draftLine = (m: AssistantMessage): string | null => {
  if (!m.noteDraft) return null;
  const state = m.noteDraft.status === 'saved' ? 'saved by the user'
    : m.noteDraft.status === 'dismissed' ? 'dismissed by the user'
    : 'not saved yet';
  return `NOTE DRAFT (${state}):\n${m.noteDraft.content.slice(0, 1500)}`;
};

const toTurns = (messages: AssistantMessage[]): AssistantTurn[] =>
  messages
    .filter(m => !m.isError)
    .map(m => ({
      role: m.role === 'user' ? 'user' as const : 'model' as const,
      text: m.role === 'user' ? m.text : [m.text, m.beyondNotes, draftLine(m)].filter(Boolean).join('\n\n'),
    }));

/** Creates a note from HTML content and tags; resolves to the new note's ID. */
export type CreateNote = (content: string, tags: string[]) => Promise<string>;

/**
 * State for the notes assistant: the conversation (restored from and saved to
 * this device), the current progress line, and send / stop / reset actions.
 *
 * `createNote` is only ever called from saveDraft, i.e. when the user approves
 * a note the assistant drafted.
 */
export const useAssistant = (memories: Memory[], createNote?: CreateNote) => {
  const [messages, setMessages] = useState<AssistantMessage[]>([]);
  const [status, setStatus] = useState<string | null>(null);
  const [isLoaded, setIsLoaded] = useState(false);
  const [savingDraftId, setSavingDraftId] = useState<string | null>(null);
  const savingRef = useRef(false);
  const createNoteRef = useRef(createNote);
  createNoteRef.current = createNote;

  // Latest values for use inside async callbacks without re-creating them.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadConversation().then(saved => {
      if (cancelled) return;
      // Don't clobber a question asked before the saved conversation arrived.
      setMessages(current => (current.length > 0 ? current : saved));
      setIsLoaded(true);
    });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
    };
  }, []);

  const commit = useCallback((next: AssistantMessage[]) => {
    messagesRef.current = next;
    setMessages(next);
    void saveConversation(next);
  }, []);

  const send = useCallback(async (text: string) => {
    const question = text.trim();
    if (!question || abortRef.current) return;

    const previous = messagesRef.current;
    const lastAnswer = [...previous].reverse().find(m => m.role === 'assistant' && !m.isError);
    commit([...previous, { id: newId(), role: 'user', text: question, timestamp: Date.now() }]);

    const controller = new AbortController();
    abortRef.current = controller;
    setStatus('Searching your notes…');

    const reply = (fields: Partial<AssistantMessage> & { text: string }) =>
      commit([...messagesRef.current, { id: newId(), role: 'assistant', timestamp: Date.now(), ...fields }]);

    try {
      const answer = await runAssistantTurn({
        question,
        history: toTurns(previous),
        memories: memoriesRef.current,
        previousSourceIds: lastAnswer?.sourceIds,
        onStatus: setStatus,
        signal: controller.signal,
      });
      reply({
        text: answer.answer,
        beyondNotes: answer.beyondNotes || undefined,
        sourceIds: answer.sourceIds,
        webSources: answer.webSources.length > 0 ? answer.webSources : undefined,
        webQueries: answer.webQueries.length > 0 ? answer.webQueries : undefined,
        noteDraft: answer.noteDraft,
      });
    } catch (e) {
      if (!(e instanceof AssistantCancelledError)) {
        console.error('[Assistant] Turn failed', e);
        const isRateLimit = e instanceof Error && e.message.includes('429');
        reply({ text: isRateLimit ? RATE_LIMIT_TEXT : ERROR_TEXT, isError: true });
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setStatus(null);
    }
  }, [commit]);

  const stop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const reset = useCallback(() => {
    abortRef.current?.abort();
    commit([]);
  }, [commit]);

  const updateDraft = useCallback((messageId: string, change: Partial<NonNullable<AssistantMessage['noteDraft']>>) => {
    commit(messagesRef.current.map(m =>
      m.id === messageId && m.noteDraft ? { ...m, noteDraft: { ...m.noteDraft, ...change } } : m,
    ));
  }, [commit]);

  /** The user approved a draft: create the note. Resolves to false on failure. */
  const saveDraft = useCallback(async (messageId: string): Promise<boolean> => {
    const draft = messagesRef.current.find(m => m.id === messageId)?.noteDraft;
    const create = createNoteRef.current;
    if (!draft || draft.status === 'saved' || !create || savingRef.current) return false;
    savingRef.current = true;
    setSavingDraftId(messageId);
    try {
      const noteId = await create(draftToHtml(draft.content), draft.tags);
      updateDraft(messageId, { status: 'saved', noteId });
      return true;
    } catch (e) {
      console.error('[Assistant] Could not save the drafted note', e);
      return false;
    } finally {
      savingRef.current = false;
      setSavingDraftId(null);
    }
  }, [updateDraft]);

  const dismissDraft = useCallback((messageId: string) => {
    updateDraft(messageId, { status: 'dismissed' });
  }, [updateDraft]);

  return {
    messages, status, isBusy: status !== null, isLoaded, send, stop, reset,
    saveDraft, dismissDraft, savingDraftId,
  };
};
