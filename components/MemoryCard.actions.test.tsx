import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeAll, vi } from 'vitest';
import MemoryCard from './MemoryCard';
import { Memory } from '../types';

const note = (tags: string[]): Memory => ({
  id: 'n1', content: 'Buy milk', timestamp: Date.UTC(2026, 10, 20), tags,
});

describe('MemoryCard action row', () => {
  beforeAll(() => {
    if (!window.matchMedia) {
      window.matchMedia = ((query: string) => ({
        matches: false, media: query, onchange: null,
        addListener: () => {}, removeListener: () => {},
        addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
      })) as unknown as typeof window.matchMedia;
    }
  });

  it('hides tags until the tags button is pressed', () => {
    render(<MemoryCard memory={note(['shopping', 'home'])} />);
    expect(screen.queryByText('#shopping')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show tags' }));
    expect(screen.getByText('#shopping')).toBeTruthy();
    expect(screen.getByText('#home')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show tags' }));
    expect(screen.queryByText('#shopping')).toBeNull();
  });

  it('keeps the overflow menu on a note with no tags or enrichment', () => {
    const onEdit = vi.fn();
    render(<MemoryCard memory={note([])} onEdit={onEdit} />);
    expect(screen.queryByRole('button', { name: 'Show tags' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
  });

  it('puts the overflow menu last in the row', () => {
    render(<MemoryCard memory={note(['home'])} />);
    const names = screen.getAllByRole('button').map(b => b.getAttribute('aria-label'));
    expect(names).toEqual(['Show tags', 'More options']);
  });
});
