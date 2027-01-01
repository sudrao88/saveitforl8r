import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import AttachmentPreview from './AttachmentPreview';
import { getPdfThumbnail } from '../utils/pdfThumbnail';
import { Attachment } from '../types';

vi.mock('../utils/pdfThumbnail', () => ({
  getCachedPdfThumbnail: () => undefined,
  getPdfThumbnail: vi.fn(),
}));

const pdf: Attachment = { id: 'p', type: 'file', mimeType: 'application/pdf', name: 'lease.pdf', data: 'data:application/pdf;base64,AAAA' };
const doc: Attachment = { id: 'd', type: 'file', mimeType: 'text/plain', name: 'list.txt', data: 'data:text/plain;base64,AAAA' };
const image: Attachment = { id: 'i', type: 'image', mimeType: 'image/png', name: 'cat.png', data: 'data:image/png;base64,AAAA' };

describe('AttachmentPreview', () => {
  beforeEach(() => { vi.mocked(getPdfThumbnail).mockReset(); });

  it('shows the first page of a PDF with its name, and opens it', async () => {
    vi.mocked(getPdfThumbnail).mockResolvedValue('data:image/jpeg;base64,PAGE');
    const onView = vi.fn();
    render(<AttachmentPreview attachments={[pdf, doc]} onView={onView} />);
    expect((await screen.findByAltText('lease.pdf')).getAttribute('src')).toBe('data:image/jpeg;base64,PAGE');
    expect(screen.getByText('lease.pdf')).toBeTruthy();
    expect(screen.getByText('+1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View lease.pdf' }));
    expect(onView).toHaveBeenCalledWith(pdf, [pdf, doc]);
  });

  it('falls back to a file tile when the PDF cannot be rendered', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(getPdfThumbnail).mockRejectedValue(new Error('bad pdf'));
    const { container } = render(<AttachmentPreview attachments={[pdf]} />);
    await vi.waitFor(() => expect(container.querySelector('.animate-spin')).toBeNull());
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByText('lease.pdf')).toBeTruthy();
    warn.mockRestore();
  });

  it('does not try to render other file types or images as PDFs', () => {
    render(<AttachmentPreview attachments={[doc]} />);
    render(<AttachmentPreview attachments={[image, pdf]} />);
    expect(screen.getByAltText('User content').getAttribute('src')).toBe(image.data);
    expect(getPdfThumbnail).not.toHaveBeenCalled();
  });

  it('shows a loading state while attachments are deferred', () => {
    render(<AttachmentPreview attachments={[{ ...pdf, data: '' }, doc]} isLoading />);
    expect(screen.getByText('2 files loading...')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});
