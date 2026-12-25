import React from 'react';
import { render } from '@testing-library/react';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import MemoryCard from './MemoryCard';
import { Memory } from '../types';

vi.mock('../services/googleMaps', () => ({
  isMapsConfigured: () => false,
  loadGoogleMaps: () => Promise.reject(new Error('no SDK in tests')),
  resolvePlaceLocations: async () => new Map(),
}));

const note = (content: string): Memory => ({ id: 'n1', content, timestamp: Date.UTC(2026, 10, 20), tags: [] });

describe('MemoryCard renders untrusted note content safely', () => {
  beforeAll(() => {
    if (!window.matchMedia) {
      window.matchMedia = ((query: string) => ({
        matches: false, media: query, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    }
  });

  it('strips script-bearing markup from content that reached storage unsanitised', () => {
    // What a CSV import or a Drive-synced note can contain.
    const { container } = render(<MemoryCard memory={note(
      'Hello <img src=x onerror="window.__pwned = 1"><script>window.__pwned = 1</script>' +
      '<a href="javascript:window.__pwned = 1">link</a><b onclick="window.__pwned = 1">bold</b>'
    )} />);

    const body = container.querySelector('.rich-editor')!;
    expect(body.querySelector('img, script, iframe')).toBeNull();
    expect(Array.from(body.querySelectorAll('*')).flatMap(el => el.getAttributeNames()).filter(n => n.startsWith('on'))).toEqual([]);
    expect(body.querySelector('a')?.getAttribute('href')).toBeNull();
    expect(body.textContent).toContain('Hello');
    expect(body.querySelector('b')?.textContent).toBe('bold');
  });

  it('keeps formatting and still turns plain URLs into links', () => {
    const { container } = render(<MemoryCard memory={note('<p><strong>Read</strong> https://example.com/a?b=1</p>')} />);

    const body = container.querySelector('.rich-editor')!;
    expect(body.querySelector('strong')?.textContent).toBe('Read');
    const link = body.querySelector('a')!;
    expect(link.getAttribute('href')).toBe('https://example.com/a?b=1');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
  });
});
