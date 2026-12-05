import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Memory } from '../types';
import { AssistantMessage } from '../services/assistantStore';

vi.mock('../hooks/useBackButton', () => ({ useBackButton: () => {} }));
vi.mock('../hooks/useKeyboardHeight', () => ({ useKeyboardHeight: () => {} }));
vi.mock('../hooks/useOnlineStatus', () => ({ useOnlineStatus: () => true }));
vi.mock('../hooks/useDeferredAutoFocus', () => ({ useDeferredAutoFocus: () => {} }));
vi.mock('./MemoryPreviewModal', () => ({
  default: ({ memory }: { memory: Memory }) => <div data-testid="preview">{memory.id}</div>,
}));
vi.mock('../services/assistantService', () => ({
  MAX_QUESTION_LENGTH: 2000,
  AssistantCancelledError: class extends Error {},
  runAssistantTurn: vi.fn(),
}));
vi.mock('../services/assistantStore', () => ({
  loadConversation: vi.fn(),
  saveConversation: vi.fn().mockResolvedValue(undefined),
}));

import AssistantPanel from './AssistantPanel';
import { loadConversation, saveConversation } from '../services/assistantStore';

const load = vi.mocked(loadConversation);
const save = vi.mocked(saveConversation);

const note = (id: string, content: string): Memory => ({ id, content, timestamp: Date.UTC(2026, 3, 20), tags: [] });
const memories = [note('n1', 'Priya says try Ichiran ramen'), note('n2', 'Flight to Tokyo')];

const answer = (extra: Partial<AssistantMessage>): AssistantMessage[] => [
  { id: 'q1', role: 'user', text: 'Is the ramen place open late?', timestamp: 1 },
  { id: 'a1', role: 'assistant', text: 'Priya suggested Ichiran.', timestamp: 2, ...extra },
];

const renderPanel = (onCreateNote = vi.fn().mockResolvedValue('new-note')) => {
  render(
    <AssistantPanel
      memories={memories} onClose={() => {}} isDocked isAuthenticated onSignIn={() => {}}
      onCreateNote={onCreateNote} onViewAttachment={() => {}}
    />,
  );
  return onCreateNote;
};

beforeEach(() => {
  load.mockReset();
  save.mockClear();
});

describe('AssistantPanel sources', () => {
  it('keeps the notes and web pages behind an answer collapsed until asked for', async () => {
    load.mockResolvedValue(answer({
      beyondNotes: 'It is open 24 hours.',
      sourceIds: ['n1', 'deleted'],
      webSources: [
        { title: 'ichiran.com', url: 'https://ichiran.com/shibuya' },
        { title: 'Unsafe', url: 'javascript:alert(1)' },
      ],
      webQueries: ['ichiran shibuya hours'],
    }));
    renderPanel();

    const toggle = await screen.findByRole('button', { name: /Sources: 1 note, 1 web page/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('From your notes')).toBeNull();
    expect(screen.queryByText('ichiran.com')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Priya says try Ichiran ramen')).toBeTruthy();
    const link = screen.getByText('ichiran.com').closest('a')!;
    expect(link.getAttribute('href')).toBe('https://ichiran.com/shibuya');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.queryByText('Unsafe')).toBeNull();
    expect(screen.getByText(/Search Google for/).closest('a')!.getAttribute('href'))
      .toBe('https://www.google.com/search?q=ichiran%20shibuya%20hours');

    fireEvent.click(screen.getByText('Priya says try Ichiran ramen'));
    expect(screen.getByTestId('preview').textContent).toBe('n1');

    fireEvent.click(toggle);
    expect(screen.queryByText('From your notes')).toBeNull();
  });

  it('shows no sources button when an answer has none', async () => {
    load.mockResolvedValue(answer({}));
    renderPanel();
    await screen.findByText('Priya suggested Ichiran.');
    expect(screen.queryByRole('button', { name: /Sources/ })).toBeNull();
  });
});

describe('AssistantPanel note drafts', () => {
  const draft = { content: '**Ichiran Shibuya**\n- Open 24 hours', tags: ['tokyo'] };

  it('creates the note only when the user presses Save', async () => {
    load.mockResolvedValue(answer({ noteDraft: draft }));
    const onCreateNote = renderPanel();

    await screen.findByText('Note draft');
    expect(screen.getByText('#tokyo')).toBeTruthy();
    expect(onCreateNote).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Save note/ }));
    await screen.findByText('Saved to your notes');
    expect(onCreateNote).toHaveBeenCalledTimes(1);
    expect(onCreateNote).toHaveBeenCalledWith('<div><b>Ichiran Shibuya</b></div><ul><li>Open 24 hours</li></ul>', ['tokyo']);
    expect(screen.queryByRole('button', { name: /Save note/ })).toBeNull();
    const stored = save.mock.calls[save.mock.calls.length - 1][0];
    expect(stored[1].noteDraft).toMatchObject({ status: 'saved', noteId: 'new-note' });
  });

  it('dismisses a draft without creating anything', async () => {
    load.mockResolvedValue(answer({ noteDraft: draft }));
    const onCreateNote = renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText('Note draft')).toBeNull());
    expect(onCreateNote).not.toHaveBeenCalled();
    expect(save.mock.calls[save.mock.calls.length - 1][0][1].noteDraft?.status).toBe('dismissed');
  });

  it('keeps the draft and reports a failed save', async () => {
    load.mockResolvedValue(answer({ noteDraft: draft }));
    renderPanel(vi.fn().mockRejectedValue(new Error('disk full')));

    fireEvent.click(await screen.findByRole('button', { name: /Save note/ }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Couldn't save/);
    expect(screen.getByRole('button', { name: /Save note/ })).toBeTruthy();
  });
});

describe('AssistantPanel copy', () => {
  const reply = { text: '**Ichiran** is the one.\n• Shibuya <b>', beyondNotes: 'Open **24 hours**.' };
  const chatText = '*Ichiran* is the one.\n- Shibuya <b>\n\n*Beyond your notes*\nOpen *24 hours*.';

  afterEach(() => vi.unstubAllGlobals());

  it('copies an answer with WhatsApp formatting and confirms it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    load.mockResolvedValue(answer(reply));
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Copy answer' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(writeText).toHaveBeenCalledWith(chatText);
  });

  it('also offers rich text where the browser supports it', async () => {
    const parts: Record<string, string> = {};
    vi.stubGlobal('Blob', class { constructor(public chunks: string[]) {} });
    vi.stubGlobal('ClipboardItem', class {
      constructor(items: Record<string, { chunks: string[] }>) {
        for (const [type, blob] of Object.entries(items)) parts[type] = blob.chunks.join('');
      }
    });
    const write = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { write }, configurable: true });
    load.mockResolvedValue(answer(reply));
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Copy answer' }));
    await screen.findByRole('button', { name: 'Copied' });
    expect(parts['text/plain']).toBe(chatText);
    expect(parts['text/html']).toBe(
      '<p><b>Ichiran</b> is the one.</p><ul><li>Shibuya &lt;b&gt;</li></ul><p><b>Beyond your notes</b></p><p>Open <b>24 hours</b>.</p>',
    );
  });

  it('offers no copy button on an error message', async () => {
    load.mockResolvedValue(answer({ isError: true }));
    renderPanel();

    await screen.findByText('Priya suggested Ichiran.');
    expect(screen.queryByRole('button', { name: 'Copy answer' })).toBeNull();
  });
});
