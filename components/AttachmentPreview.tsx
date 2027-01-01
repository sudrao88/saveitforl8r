import React, { useEffect, useRef, useState } from 'react';
import { FileText, Loader2, Maximize2 } from 'lucide-react';
import { Attachment } from '../types';
import { getCachedPdfThumbnail, getPdfThumbnail } from '../utils/pdfThumbnail';

const PDF_DATA_URI = /^data:application\/pdf[;,]/i;
const MEDIA_CLASS = 'w-full h-full object-cover transition-transform duration-(--duration-slow) group-hover/preview:scale-105';
const BADGE_CLASS = 'bg-(--color-surface-overlay)/80 text-(--color-text-primary) text-xs font-medium px-2 py-0.5 rounded-(--radius-full) backdrop-blur-md';

/** The first page of a PDF, or a file tile while it renders and for other file types. */
const DocumentPreview: React.FC<{ attachment: Attachment }> = ({ attachment }) => {
  const { id, name } = attachment;
  const pdfData = attachment.data && PDF_DATA_URI.test(attachment.data) ? attachment.data : undefined;
  const ref = useRef<HTMLDivElement>(null);
  const [thumbnail, setThumbnail] = useState(() => pdfData && getCachedPdfThumbnail(id, pdfData));
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!pdfData || thumbnail || failed) return;
    let cancelled = false;
    const load = () => {
      getPdfThumbnail(id, pdfData).then(
        url => { if (!cancelled) setThumbnail(url); },
        err => {
          console.warn('PDF preview failed:', err);
          if (!cancelled) setFailed(true);
        },
      );
    };
    // Render only once the card is near the screen.
    if (!ref.current || typeof IntersectionObserver === 'undefined') {
      load();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }, { rootMargin: '300px' });
    observer.observe(ref.current);
    return () => { cancelled = true; observer.disconnect(); };
  }, [id, pdfData, thumbnail, failed]);

  if (thumbnail) return <img src={thumbnail} alt={name} className={`${MEDIA_CLASS} object-top`} />;
  return (
    <div ref={ref} className="w-full h-full flex items-center justify-center bg-(--color-surface-raised)">
      {pdfData && !failed
        ? <Loader2 size={24} className="text-(--color-text-tertiary) animate-spin" />
        : <FileText size={40} className="text-(--color-text-tertiary)" />}
    </div>
  );
};

interface AttachmentPreviewProps {
  /** Every attachment of the note, in viewer order. The first one is shown. */
  attachments: Attachment[];
  /** The attachment data has not been downloaded yet. */
  isLoading?: boolean;
  isDialog?: boolean;
  onView?: (attachment: Attachment, allAttachments: Attachment[]) => void;
}

/** Full-width preview at the top of a note card, the same for images and files. */
const AttachmentPreview: React.FC<AttachmentPreviewProps> = ({ attachments, isLoading, isDialog, onView }) => {
  const first = attachments[0];
  if (!first) return null;
  const frame = `relative shrink-0 overflow-hidden rounded-t-(--radius-xl) bg-(--color-surface-overlay)/50 aspect-video sm:aspect-[2/1] ${isDialog ? 'max-h-[50vh]' : ''}`;

  if (isLoading) {
    return (
      <div className={`${frame} flex items-center justify-center`}>
        <Loader2 size={24} className="text-(--color-text-tertiary) animate-spin" />
        {attachments.length > 1 && (
          <div className={`absolute bottom-2 right-2 ${BADGE_CLASS}`}>{attachments.length} files loading...</div>
        )}
      </div>
    );
  }

  const isImage = first.type === 'image';
  const open = () => onView?.(first, attachments);
  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={`View ${first.name}`}
      className={`${frame} group/preview cursor-zoom-in`}
      onClick={(e) => { e.stopPropagation(); open(); }}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        e.stopPropagation();
        open();
      }}
    >
      {isImage
        ? <img src={first.data} alt="User content" loading="lazy" className={MEDIA_CLASS} />
        : <DocumentPreview key={first.id} attachment={first} />}
      <div className="absolute inset-0 bg-black/20 opacity-0 group-hover/preview:opacity-100 transition-opacity flex items-center justify-center">
        <Maximize2 className="text-(--color-text-primary)" size={24} />
      </div>
      <div className="absolute bottom-2 inset-x-2 flex items-center justify-end gap-2">
        {!isImage && (
          <div className={`${BADGE_CLASS} mr-auto min-w-0 flex items-center gap-1.5`}>
            <FileText size={12} className="shrink-0" />
            <span className="truncate">{first.name}</span>
          </div>
        )}
        {attachments.length > 1 && <div className={`${BADGE_CLASS} shrink-0`}>+{attachments.length - 1}</div>}
      </div>
    </div>
  );
};

export default AttachmentPreview;
