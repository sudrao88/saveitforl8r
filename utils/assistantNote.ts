import { escapeHtml, linkifyUrls } from './editorUtils';

/**
 * A note the assistant offers to save. The assistant cannot write anything
 * itself: the app shows the draft and creates the note only when the user
 * approves it.
 */
export interface AssistantNoteDraft {
  /** Plain text; "- " bullet lines and **bold** allowed. */
  content: string;
  tags: string[];
  /** Unset while the user has not decided yet. */
  status?: 'saved' | 'dismissed';
  /** The note created from this draft. */
  noteId?: string;
}

const inline = (line: string): string =>
  linkifyUrls(escapeHtml(line)).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');

/**
 * The draft's plain text as note HTML, in the shape the editor produces: one
 * <div> per line and <ul> for bullet runs. Everything is escaped first, so
 * the draft can never inject markup into the note.
 */
export const draftToHtml = (content: string): string => {
  const out: string[] = [];
  let bullets: string[] = [];
  const flush = () => {
    if (bullets.length > 0) out.push(`<ul>${bullets.map(b => `<li>${b}</li>`).join('')}</ul>`);
    bullets = [];
  };
  const lines = content.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    const bullet = /^[-*•]\s+/.test(line);
    if (bullet) {
      bullets.push(inline(line.replace(/^[-*•]\s+/, '')));
      continue;
    }
    flush();
    out.push(line ? `<div>${inline(line)}</div>` : '<div><br></div>');
  }
  flush();
  return out.join('');
};
