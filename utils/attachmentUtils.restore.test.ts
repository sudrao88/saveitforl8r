import { describe, it, expect } from 'vitest';
import { restoreAttachmentData, isAttachmentDataMissing } from './attachmentUtils';
import { Attachment } from '../types';

const att = (id: string, data?: string, extra: Partial<Attachment> = {}): Attachment =>
  ({ id, type: 'image', mimeType: 'image/png', name: `${id}.png`, data, ...extra });

describe('isAttachmentDataMissing', () => {
  it('is true only when there is neither data nor a file reference', () => {
    expect(isAttachmentDataMissing(att('a', ''))).toBe(true);
    expect(isAttachmentDataMissing(att('a', undefined))).toBe(true);
    expect(isAttachmentDataMissing(att('a', 'AAAA'))).toBe(false);
    expect(isAttachmentDataMissing(att('a', undefined, { fileUri: 'files/x' }))).toBe(false);
  });
});

describe('restoreAttachmentData', () => {
  it('fills blank data from the stored attachment with the same id', () => {
    expect(restoreAttachmentData([att('a', ''), att('b', 'NEW')], [att('a', 'AAAA'), att('b', 'OLD')]))
      .toEqual([att('a', 'AAAA'), att('b', 'NEW')]);
  });

  it('does not add attachments that are no longer in the list', () => {
    expect(restoreAttachmentData([att('a', '')], [att('a', 'AAAA'), att('removed', 'BBBB')])).toEqual([att('a', 'AAAA')]);
  });

  it('leaves an attachment blank when the stored copy has no data either', () => {
    expect(restoreAttachmentData([att('a', '')], [att('a', '')])).toEqual([att('a', '')]);
  });

  it('returns the same array when nothing is missing', () => {
    const list = [att('a', 'AAAA')];
    expect(restoreAttachmentData(list, [att('a', 'OLD')])).toBe(list);
  });
});
