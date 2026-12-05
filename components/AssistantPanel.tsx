import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Check, ChevronDown, Copy, ExternalLink, Globe, Loader2, MessageCircleQuestion, NotebookPen, Search, Square, SquarePen, WifiOff, X } from 'lucide-react';
import { Memory, Attachment, CalendarEvent, TodoItem } from '../types';
import MemoryPreviewModal from './MemoryPreviewModal';
import { btn, card, chip, input, overlay, text } from '../styles/design-system';
import { useAssistant } from '../hooks/useAssistant';
import { useBackButton } from '../hooks/useBackButton';
import { useKeyboardHeight } from '../hooks/useKeyboardHeight';
import { useDeferredAutoFocus } from '../hooks/useDeferredAutoFocus';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { AssistantMessage } from '../services/assistantStore';
import { MAX_QUESTION_LENGTH } from '../services/assistantService';
import { isSafeWebUrl, WebSource } from '../services/assistantWeb';
import { AssistantNoteDraft } from '../utils/assistantNote';
import { noteTitle, formatNoteDate } from '../utils/noteLabels';

interface AssistantPanelProps {
  memories: Memory[];
  onClose: () => void;
  /** Desktop: docked beside the feed. Otherwise a full-screen sheet. */
  isDocked: boolean;
  isAuthenticated: boolean;
  onSignIn: () => void;
  /** Saves a note the user approved from an assistant draft; resolves to its ID. */
  onCreateNote: (content: string, tags: string[]) => Promise<string>;
  onViewAttachment: (attachment: Attachment, allAttachments: Attachment[]) => void;
  onDelete?: (id: string) => void;
  onEdit?: (memory: Memory) => void;
  onUpdate?: (id: string, content: string) => void;
  onTogglePin?: (id: string, isPinned: boolean) => void;
  calendarEvents?: CalendarEvent[];
  todoItems?: TodoItem[];
}

const SUGGESTIONS = [
  'What did I save this week?',
  'What are my open action items?',
  'Which places have I saved?',
];

/** Inline **bold** only; everything else is rendered as plain text. */
const InlineText: React.FC<{ value: string }> = ({ value }) => (
  <>
    {value.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
      part.startsWith('**') && part.endsWith('**') && part.length > 4 ? (
        <strong key={i} className="font-semibold text-(--color-text-primary)">{part.slice(2, -2)}</strong>
      ) : (
        <React.Fragment key={i}>{part}</React.Fragment>
      ),
    )}
  </>
);

/**
 * Renders assistant text as paragraphs and "- " bullet lists. The text is
 * never treated as HTML, so nothing a note or the model contains can inject
 * markup.
 */
const AnswerText: React.FC<{ value: string }> = ({ value }) => {
  const blocks: { bullets: boolean; lines: string[] }[] = [];
  for (const raw of value.split('\n')) {
    const line = raw.trim();
    if (!line) {
      blocks.push({ bullets: false, lines: [] });
      continue;
    }
    const bullet = /^[-*•]\s+/.test(line);
    const body = bullet ? line.replace(/^[-*•]\s+/, '') : line;
    const last = blocks[blocks.length - 1];
    if (last && last.lines.length > 0 && last.bullets === bullet) last.lines.push(body);
    else blocks.push({ bullets: bullet, lines: [body] });
  }
  return (
    <div className="flex flex-col gap-2 select-text">
      {blocks.filter(b => b.lines.length > 0).map((b, i) =>
        b.bullets ? (
          <ul key={i} className="list-disc pl-4 flex flex-col gap-1">
            {b.lines.map((l, j) => <li key={j}><InlineText value={l} /></li>)}
          </ul>
        ) : (
          <p key={i}>
            {b.lines.map((l, j) => (
              <React.Fragment key={j}>{j > 0 && <br />}<InlineText value={l} /></React.Fragment>
            ))}
          </p>
        ),
      )}
    </div>
  );
};

const BULLET = /^[-*•]\s+/;

/**
 * An answer as text that keeps its formatting when pasted into WhatsApp,
 * which marks bold with single asterisks and lists with "- ".
 */
const answerAsChatText = (m: AssistantMessage): string => {
  const convert = (value: string) => value
    .split('\n')
    .map(line => line.trim().replace(BULLET, '- ').replace(/\*\*([^*]+)\*\*/g, (_, bold: string) => `*${bold.trim()}*`))
    .join('\n')
    .trim();
  return [
    m.text ? convert(m.text) : '',
    m.beyondNotes ? `*Beyond your notes*\n${convert(m.beyondNotes)}` : '',
  ].filter(Boolean).join('\n\n');
};

const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/**
 * The same answer as HTML, for apps that paste rich text (mail, documents).
 * Everything is escaped first, so only the tags written here can appear.
 */
const answerAsHtml = (m: AssistantMessage): string => {
  const inline = (value: string) => escapeHtml(value).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  const convert = (value: string) => {
    const out: string[] = [];
    let para: string[] = [];
    let items: string[] = [];
    const flush = () => {
      if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
      if (items.length) out.push(`<ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`);
      para = [];
      items = [];
    };
    for (const raw of value.split('\n')) {
      const line = raw.trim();
      if (!line) flush();
      else if (BULLET.test(line)) {
        if (para.length) flush();
        items.push(inline(line.replace(BULLET, '')));
      } else {
        if (items.length) flush();
        para.push(inline(line));
      }
    }
    flush();
    return out.join('');
  };
  return [
    m.text ? convert(m.text) : '',
    m.beyondNotes ? `<p><b>Beyond your notes</b></p>${convert(m.beyondNotes)}` : '',
  ].join('');
};

/**
 * Puts both forms on the clipboard: chat apps take the plain text, rich-text
 * editors take the HTML.
 */
const copyAnswer = async (m: AssistantMessage): Promise<boolean> => {
  const value = answerAsChatText(m);
  try {
    if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
      await navigator.clipboard.write([new ClipboardItem({
        'text/plain': new Blob([value], { type: 'text/plain' }),
        'text/html': new Blob([answerAsHtml(m)], { type: 'text/html' }),
      })]);
      return true;
    }
  } catch {
    // Fall through to plain text only.
  }
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Older browsers and insecure contexts have no async clipboard.
    const el = document.createElement('textarea');
    el.value = value;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    document.body.appendChild(el);
    el.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    el.remove();
    return ok;
  }
};

/** Copies one answer; the icon confirms for a moment, then resets. */
const CopyAnswerButton: React.FC<{ message: AssistantMessage }> = ({ message }) => {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = async () => {
    const ok = await copyAnswer(message);
    setState(ok ? 'copied' : 'failed');
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 2000);
  };

  const label = state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : 'Copy answer';
  return (
    <div className="flex items-center gap-1.5 -ml-2">
      <button onClick={copy} className={`${btn.base} ${btn.icon}`} aria-label={label} title={label}>
        {state === 'copied'
          ? <Check size={16} className="text-(--color-success)" />
          : <Copy size={16} />}
      </button>
      <span className={text.caption} role="status">{state === 'idle' ? '' : label}</span>
    </div>
  );
};

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/**
 * The notes and web pages behind an answer, collapsed behind one button so
 * the answer itself stays in view.
 */
const AnswerSources: React.FC<{
  notes: Memory[];
  webSources: WebSource[];
  webQueries: string[];
  onOpenNote: (id: string) => void;
}> = ({ notes, webSources, webQueries, onOpenNote }) => {
  const [isOpen, setIsOpen] = useState(false);
  const panelId = React.useId();
  if (notes.length === 0 && webSources.length === 0) return null;

  const summary = [
    notes.length > 0 ? count(notes.length, 'note', 'notes') : null,
    webSources.length > 0 ? count(webSources.length, 'web page', 'web pages') : null,
  ].filter(Boolean).join(', ');

  return (
    <section aria-label="Sources for this answer">
      <button
        onClick={() => setIsOpen(open => !open)}
        aria-expanded={isOpen}
        aria-controls={panelId}
        className={btn.outlinedSm}
      >
        Sources: {summary}
        <ChevronDown size={14} className={`transition-transform duration-(--duration-fast) ${isOpen ? 'rotate-180' : ''}`} />
      </button>
      {isOpen && (
        <div id={panelId} className="flex flex-col gap-3 mt-3">
          {notes.length > 0 && (
            <div>
              <h4 className={`${text.label} mb-1`}>From your notes</h4>
              <ul>
                {notes.map(n => (
                  <li key={n.id}>
                    <button onClick={() => onOpenNote(n.id)} className={`${btn.base} ${btn.listRow} py-2`}>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm text-(--color-text-secondary) line-clamp-1">{noteTitle(n)}</p>
                        <p className={text.caption}>{formatNoteDate(n.timestamp)}</p>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {webSources.length > 0 && (
            <div>
              <h4 className={`${text.label} mb-1`}>From the web</h4>
              <ul>
                {webSources.map(s => (
                  <li key={s.url}>
                    <a href={s.url} target="_blank" rel="noopener noreferrer" className={`${btn.base} ${btn.listRow} py-2`}>
                      <Globe size={14} className="text-(--color-text-tertiary) shrink-0" />
                      <span className="flex-1 min-w-0 text-sm text-(--color-text-secondary) line-clamp-1">{s.title}</span>
                      <ExternalLink size={12} className="text-(--color-text-tertiary) shrink-0" />
                    </a>
                  </li>
                ))}
                {webQueries.map(q => (
                  <li key={q}>
                    <a
                      href={`https://www.google.com/search?q=${encodeURIComponent(q)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`${btn.base} ${btn.listRow} py-2`}
                    >
                      <Search size={14} className="text-(--color-text-tertiary) shrink-0" />
                      <span className="flex-1 min-w-0 text-sm text-(--color-text-tertiary) line-clamp-1">Search Google for “{q}”</span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

/**
 * A note the assistant drafted. Nothing is saved until the user presses
 * "Save note"; the assistant has no way to create a note on its own.
 */
const NoteDraftCard: React.FC<{
  draft: AssistantNoteDraft;
  isSaving: boolean;
  canView: boolean;
  onSave: () => Promise<boolean>;
  onDismiss: () => void;
  onView: () => void;
}> = ({ draft, isSaving, canView, onSave, onDismiss, onView }) => {
  const [failed, setFailed] = useState(false);
  if (draft.status === 'dismissed') return null;
  const isSaved = draft.status === 'saved';

  const save = async () => {
    setFailed(false);
    setFailed(!(await onSave()));
  };

  return (
    <section className={`${card.base} p-3`} aria-label="Note draft">
      <h4 className={`${text.label} mb-2 flex items-center gap-1.5`}>
        <NotebookPen size={12} /> {isSaved ? 'Saved note' : 'Note draft'}
      </h4>
      <div className="text-sm leading-relaxed text-(--color-text-primary) break-words">
        <AnswerText value={draft.content} />
      </div>
      {draft.tags.length > 0 && (
        <p className={`${text.caption} mt-2`}>{draft.tags.map(t => `#${t}`).join(' ')}</p>
      )}
      <div className="flex items-center gap-2 mt-3">
        {isSaved ? (
          <>
            <p className={`${text.caption} flex-1 flex items-center gap-1.5`}>
              <Check size={12} className="text-(--color-success)" /> Saved to your notes
            </p>
            {canView && (
              <button onClick={onView} className={`${btn.base} ${btn.secondarySm}`}>View note</button>
            )}
          </>
        ) : (
          <>
            <button onClick={save} disabled={isSaving} className={`${btn.base} ${btn.primarySm} gap-1.5`}>
              {isSaving && <Loader2 size={12} className="animate-spin" />} Save note
            </button>
            <button onClick={onDismiss} disabled={isSaving} className={`${btn.base} ${btn.secondarySm}`}>Dismiss</button>
          </>
        )}
      </div>
      {failed && !isSaved && (
        <p className="text-xs text-(--color-danger) mt-2" role="alert">Couldn't save the note. Try again.</p>
      )}
    </section>
  );
};

const AssistantPanel: React.FC<AssistantPanelProps> = ({
  memories, onClose, isDocked, isAuthenticated, onSignIn, onCreateNote,
  onViewAttachment, onDelete, onEdit, onUpdate, onTogglePin, calendarEvents, todoItems,
}) => {
  const {
    messages, status, isBusy, isLoaded, send, stop, reset, saveDraft, dismissDraft, savingDraftId,
  } = useAssistant(memories, onCreateNote);
  const isOnline = useOnlineStatus();
  const [draft, setDraft] = useState('');
  const [previewMemoryId, setPreviewMemoryId] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  useBackButton(() => setPreviewMemoryId(null), previewMemoryId !== null);
  useKeyboardHeight();
  // On a phone the keyboard would cover a restored conversation, so only
  // focus the box straight away when the panel is docked.
  useDeferredAutoFocus(inputRef, { enabled: isDocked });

  // The full-screen sheet scrolls internally; keep the feed behind it still.
  useEffect(() => {
    if (isDocked) return;
    const html = document.documentElement;
    const body = document.body;
    const prev = { html: html.style.overflow, body: body.style.overflow };
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    return () => {
      html.style.overflow = prev.html;
      body.style.overflow = prev.body;
    };
  }, [isDocked]);

  // Keep the newest message and the progress line in view.
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end' });
  }, [messages.length, status, isLoaded]);

  // Grow the box with its content, up to a few lines.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 128)}px`;
  }, [draft]);

  const byId = useMemo(() => new Map(memories.map(m => [m.id, m])), [memories]);
  const previewMemory = previewMemoryId ? byId.get(previewMemoryId) : undefined;

  const canAsk = isOnline && isAuthenticated;
  const canSend = canAsk && !isBusy && draft.trim().length > 0;

  const submit = (value: string) => {
    if (!canAsk || isBusy || !value.trim()) return;
    setDraft('');
    void send(value);
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit(draft);
    } else if (e.key === 'Escape' && !draft) {
      onClose();
    }
  };

  const renderMessage = (m: AssistantMessage) => {
    if (m.role === 'user') {
      return (
        <div key={m.id} className="flex justify-end">
          <p className="max-w-[85%] px-3 py-2 rounded-(--radius-xl) bg-(--color-accent-muted) text-sm text-(--color-text-primary) whitespace-pre-wrap break-words select-text">
            {m.text}
          </p>
        </div>
      );
    }
    const sources = (m.sourceIds || []).map(id => byId.get(id)).filter((n): n is Memory => !!n);
    const webSources = (m.webSources || []).filter(s => s && isSafeWebUrl(s.url));
    const draft = m.noteDraft;
    return (
      <div key={m.id} className="flex flex-col gap-3">
        {m.text && (
          <div className={`text-sm leading-relaxed break-words ${m.isError ? 'text-(--color-danger)' : 'text-(--color-text-primary)'}`}>
            <AnswerText value={m.text} />
          </div>
        )}
        {m.beyondNotes && (
          <section className={`${card.base} p-3`} aria-label="Beyond your notes">
            <h4 className={`${text.label} mb-2`}>Beyond your notes</h4>
            <div className="text-sm leading-relaxed text-(--color-text-secondary) break-words">
              <AnswerText value={m.beyondNotes} />
            </div>
          </section>
        )}
        {draft && (
          <NoteDraftCard
            draft={draft}
            isSaving={savingDraftId === m.id}
            canView={!!draft.noteId && byId.has(draft.noteId)}
            onSave={() => saveDraft(m.id)}
            onDismiss={() => dismissDraft(m.id)}
            onView={() => draft.noteId && setPreviewMemoryId(draft.noteId)}
          />
        )}
        <AnswerSources
          notes={sources}
          webSources={webSources}
          webQueries={webSources.length > 0 ? (m.webQueries || []) : []}
          onOpenNote={setPreviewMemoryId}
        />
        {!m.isError && (m.text || m.beyondNotes) && <CopyAnswerButton message={m} />}
      </div>
    );
  };

  return (
    <div className={`h-full flex flex-col overflow-hidden bg-(--color-surface-base) ${isDocked ? 'border-l border-(--color-border-default)' : ''}`}>
      {/* Header */}
      <div className="flex-none border-b border-(--color-border-default) px-4 pb-3 pt-[calc(0.75rem+var(--sat))] flex items-center gap-2">
        <MessageCircleQuestion size={18} className="text-(--color-accent-hover) shrink-0" />
        <h2 className={`${text.subheading} flex-1`}>Assistant</h2>
        {messages.length > 0 && (
          <button onClick={reset} className={`${btn.base} ${btn.ghost} gap-1.5 text-xs`}>
            <SquarePen size={14} /> New chat
          </button>
        )}
        <button onClick={onClose} className={overlay.closeBtnRight} aria-label="Close assistant">
          <X size={22} />
        </button>
      </div>

      {/* Conversation */}
      <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-4" aria-live="polite">
        {isLoaded && messages.length === 0 ? (
          <div className="flex flex-col items-center text-center max-w-sm mx-auto pt-12">
            <MessageCircleQuestion size={40} className="text-(--color-text-tertiary) mb-4" />
            <p className={text.body}>
              Ask about anything you've saved. Answers come from your notes first; I can also check the web, and draft a note for you to save.
            </p>
            <div className="flex flex-wrap justify-center gap-2 mt-6">
              {SUGGESTIONS.map(s => (
                <button key={s} onClick={() => submit(s)} disabled={!canAsk} className={`${chip.base} ${chip.inactive} font-medium disabled:opacity-50`}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="flex flex-col gap-6 max-w-2xl mx-auto">
            {messages.map(renderMessage)}
            {status && (
              <p className={`${text.caption} flex items-center gap-1.5`}>
                <Loader2 size={12} className="animate-spin" /> {status}
              </p>
            )}
          </div>
        )}
        <div ref={endRef} />
      </div>

      {/* Composer */}
      <div
        className="flex-none border-t border-(--color-border-default) px-3 pt-3"
        style={{ paddingBottom: isDocked ? '0.75rem' : 'max(calc(var(--kb-inset, 0px) + 0.75rem), var(--sab))' }}
      >
        {!isOnline ? (
          <p className={`${text.caption} flex items-center gap-1.5 pb-2`}>
            <WifiOff size={12} /> You're offline. The assistant needs a connection.
          </p>
        ) : !isAuthenticated ? (
          <div className="flex items-center gap-3 pb-2">
            <p className={`${text.caption} flex-1`}>Sign in with Google to use the assistant.</p>
            <button onClick={onSignIn} className={`${btn.base} ${btn.primarySm} shrink-0`}>Sign in</button>
          </div>
        ) : null}
        <div className="flex items-end gap-2 max-w-2xl mx-auto">
          <textarea
            ref={inputRef}
            rows={1}
            maxLength={MAX_QUESTION_LENGTH}
            className={`${input.textarea} text-base no-scrollbar`}
            placeholder="Ask about your notes"
            aria-label="Ask about your notes"
            value={draft}
            disabled={!canAsk}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          {isBusy ? (
            <button onClick={stop} className={`${btn.base} ${btn.secondary} p-2.5 shrink-0`} aria-label="Stop">
              <Square size={18} />
            </button>
          ) : (
            <button
              onClick={() => submit(draft)}
              disabled={!canSend}
              className={`${btn.base} ${canSend ? btn.cta : btn.ctaDisabled}`}
              aria-label="Send"
            >
              <ArrowUp size={18} />
            </button>
          )}
        </div>
      </div>

      {previewMemory && (
        <MemoryPreviewModal
          memory={previewMemory}
          onClose={() => setPreviewMemoryId(null)}
          onViewAttachment={onViewAttachment}
          onDelete={onDelete}
          onEdit={onEdit}
          onUpdate={onUpdate}
          onTogglePin={onTogglePin}
          calendarEvents={calendarEvents}
          todoItems={todoItems}
        />
      )}
    </div>
  );
};

export default AssistantPanel;
