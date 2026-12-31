
/** A place a note mentions. `placeId`/`mapsUri` are set only when the place was
 *  matched to a Google Maps grounding result. */
export interface EnrichmentPlace {
  name: string;
  address?: string;
  placeId?: string;
  mapsUri?: string;
}

export interface GeoLocation {
  latitude: number;
  longitude: number;
  accuracy?: number;
}

export interface EntityContext {
  type: string; // 'Movie', 'Book', 'Music', 'Product', 'Other'
  title?: string;
  subtitle?: string; // Author, Director, Artist, or Year
  description?: string; // Synopsis or details
  rating?: string; // e.g. "4.5/5" or "98%"
}

export interface TemporalContext {
  relevantAt?: {
    start: string;            // ISO date or fuzzy ("2026-03", "summer 2026")
    end?: string;             // For ranges (trips, seasons)
    isRecurring?: boolean;    // Birthdays, anniversaries
    recurrenceRule?: string;  // "yearly", "monthly"
  };
  urgency?: 'low' | 'medium' | 'high';
  inferenceConfidence: number;  // 0–1; below 0.5 triggers Layer 3 nudge
}

export interface LinkPreview {
  url: string;
  imageData: string;      // Base64 data URI
  imageMimeType: string;
  title?: string;
  description?: string;
}

/** Readable text of one attachment (OCR / document text), for search. */
export interface AttachmentText {
  /** Attachment.id, when the server was given one. */
  id?: string;
  /** File name at the time of enrichment. */
  name: string;
  /** Whitespace-collapsed plain text, capped server-side. */
  text: string;
}

/** One embedded passage of an attachment's text. */
export interface AttachmentChunk {
  /** Index into EnrichmentData.attachmentText. */
  a: number;
  /** Character range [s, e) of the passage in that attachment's text. */
  s: number;
  e: number;
  /** Unit vector of the passage, from the note embedding model. */
  v: number[];
}

export interface EnrichmentData {
  [key: string]: unknown;
  summary: string;
  visualDescription?: string; // For images
  locationIsRelevant?: boolean;
  locationContext?: {
    name?: string;
    address?: string;
    website?: string;
    operatingHours?: string;
    latitude?: number;
    longitude?: number;
    mapsUri?: string; // Google Maps link, set server-side from Maps grounding
    placeId?: string; // Google Maps place ID from Maps grounding
  };
  /** Every place the note mentions, in order. For map rendering: resolve each
   *  placeId to a position at render time (coordinates aren't stored). */
  places?: EnrichmentPlace[];
  entityContext?: EntityContext;
  suggestedTags: string[];
  temporalContext?: TemporalContext;

  // Similarity embedding (server-generated, powers client-side Related
  // Memories). Unit-normalized vector; synced with the memory, matched locally.
  embedding?: number[];
  embeddingModel?: string;

  // Attachment search data (server-generated at enrichment; see
  // server/lib/attachmentText.js). Searched on the device, never sent back.
  attachmentText?: AttachmentText[];
  attachmentChunks?: AttachmentChunk[];

  // Smart enrichment fields (populated based on content classification)
  keyPoints?: string[];
  actionItems?: string[];
  decisions?: string[];
  openQuestions?: string[];
  themes?: string[];
  sentiment?: string;
  contentType?: string;
  enrichmentStrategy?: string;
  sourceUrl?: string;            // User-provided URL (used as the link CTA)

  // Content-type-specific fields
  ingredients?: string[];        // recipe
  instructions?: string[];       // recipe
  pros?: string[];               // product, comparison
  cons?: string[];               // product, comparison
  price?: string;                // product, wishlist
  whereToBuy?: string;           // product, wishlist
  date?: string;                 // event
  rsvpStatus?: string;           // event
  menuHighlights?: string[];     // place/restaurant
  ratings?: string;              // place/restaurant, book, movie/tv
  keyMoments?: string[];         // video
  transcriptSummary?: string;    // video, podcast
  author?: string;               // social_media_post, quote, book, research
  engagement?: string;           // social_media_post
  relatedPosts?: string[];       // social_media_post
  methodology?: string;          // research/academic
  keyFindings?: string[];        // research/academic
  citations?: string[];          // research/academic
  company?: string;              // job_listing
  role?: string;                 // job_listing
  requirements?: string[];       // job_listing
  salary?: string;               // job_listing
  itinerary?: string[];          // travel
  costEstimate?: string;         // travel
  packingList?: string[];        // travel
  artist?: string;               // music
  album?: string;                // music
  genre?: string;                // music, book, movie/tv
  mood?: string;                 // music
  cast?: string[];               // movie/tv
  whereToWatch?: string;         // movie/tv
  host?: string;                 // podcast
  keyTopics?: string[];          // podcast
  episodeLength?: string;        // podcast
  source?: string;               // quote
  context?: string;              // quote
  language?: string;             // code_snippet
  purpose?: string;              // code_snippet
  dependencies?: string[];       // code_snippet
  contactName?: string;          // contact
  phone?: string;                // contact
  email?: string;                // contact
  contactNotes?: string;         // contact
  condition?: string;            // health
  recommendations?: string[];    // health
  followUp?: string;             // health
  amount?: string;               // financial
  category?: string;             // financial
  dueDate?: string;              // financial
  documentType?: string;         // legal
  keyClauses?: string[];         // legal
  deadlines?: string[];          // legal
  subject?: string;              // educational
  keyConcepts?: string[];        // educational
  studyNotes?: string[];         // educational

  // Link preview images (fetched from og:image during enrichment)
  linkPreviews?: LinkPreview[];

  // Calendar event detection (populated when date-based events are found)
  detectedEvents?: DetectedEvent[];

  // Action item detection (populated when tasks/to-dos are found)
  detectedActionItems?: DetectedActionItem[];

}

export type RecurrenceFrequency = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface DetectedEvent {
  title: string;
  startDate: string;           // ISO 8601 — "2026-06-15T16:00:00"
  endDate?: string;            // Optional end time
  allDay: boolean;             // true when only a date is known, no specific time
  location?: string;           // Venue or address
  people?: string[];           // People involved
  status: 'confirmed' | 'tentative' | 'cancelled';
  isRecurring?: boolean;                      // True for repeating events
  recurrenceFrequency?: RecurrenceFrequency;  // How often it repeats
  recurrenceEndDate?: string;                 // ISO 8601 end boundary
  recurrenceDayOfWeek?: number;               // 0=Sun..6=Sat (for weekly)
}

export interface CalendarEvent {
  id: string;
  memoryId: string;            // Source note that generated this event
  title: string;
  description?: string;        // Brief context from the note
  startDate: string;           // ISO 8601
  endDate?: string;
  allDay: boolean;
  location?: string;
  people?: string[];
  status: 'confirmed' | 'tentative' | 'cancelled';
  createdAt: number;
  updatedAt: number;
  isDeleted?: boolean;         // Soft-delete for sync
  recurringGroupId?: string;   // Shared UUID across all occurrences of a recurring series
  recurrenceRule?: {
    frequency: RecurrenceFrequency;
    endDate?: string;
  };
  occurrenceDate?: string;     // The specific date this occurrence represents
  isModifiedOccurrence?: boolean; // True when the user edited this single occurrence apart from its series
}

export interface DetectedActionItem {
  title: string;
  deadline?: string;           // ISO 8601 date — "2026-06-15" or "2026-06-15T16:00:00"
  priority?: 'low' | 'medium' | 'high';
}

export interface TodoItem {
  id: string;
  memoryId: string;            // Source note that generated this item
  title: string;
  description?: string;        // Brief context from the note summary
  deadline?: string;           // ISO 8601
  priority: 'low' | 'medium' | 'high';
  isCompleted: boolean;
  completedAt?: number;        // Timestamp when marked done
  createdAt: number;
  updatedAt: number;
  isDeleted?: boolean;         // Soft-delete for sync
  isDismissed?: boolean;       // User explicitly rejected this item
  dismissedAt?: number;        // Timestamp when dismissed
}

export interface Attachment {
  id: string;
  type: 'image' | 'file';
  mimeType: string;
  data?: string; // Base64 Data URI — optional when fileUri is used
  name: string;
  fileUri?: string;       // Gemini File API URI (set after chunked upload)
  geminiFileName?: string; // Gemini file name (for cleanup tracking)
}

export interface QuickNoteState {
  content: string;
  attachments: Attachment[];
  tags: string[];
}

/**
 * Enrichment lifecycle for a Memory. Replaces the overloaded
 * isPending + processingError boolean pair, which conflated three
 * distinct conditions (submit-failed, server-failed, client-side-timeout)
 * and caused premature failure UI for in-flight server jobs.
 */
export type EnrichmentStatus =
  | 'submitting'    // POST /api/enrich is in flight (or queued offline)
  | 'processing'    // Server accepted; awaiting Firestore completion
  | 'failed_submit' // Submit threw — server doesn't know about this memory
  | 'failed_server' // Server's Firestore record explicitly says 'failed'
  | 'completed';

export interface Memory {
  id: string;
  timestamp: number;
  content: string; // User text
  image?: string; // Legacy field for backward compatibility
  attachments?: Attachment[]; // New field for multiple files
  location?: GeoLocation;
  enrichment?: EnrichmentData;
  tags: string[]; // Finalized tags
  enrichmentStatus?: EnrichmentStatus;
  /** ID of the latest enrichment submission. Results carrying a different ID
   *  belong to an earlier submission (e.g. before an edit) and are ignored. */
  enrichmentRequestId?: string;
  /** @deprecated Mirrored from enrichmentStatus for backward compatibility. Use isMemoryInFlight(). */
  isPending?: boolean;
  isDeleting?: boolean; // UI state for deletion animation
  /** @deprecated Mirrored from enrichmentStatus for backward compatibility. Use isMemoryFailed(). */
  processingError?: boolean;
  isDeleted?: boolean; // Persistent soft-delete flag for sync
  isPinned?: boolean;
  isDeletionDismissed?: boolean; // User dismissed this note from deletion suggestions
  _attachmentsDeferred?: boolean; // Transient UI flag: attachment data not yet loaded
  /** Transient: the stored record could not be decrypted, so `content` is a
   *  placeholder. Never persisted or uploaded — that would replace the real note. */
  _decryptFailed?: boolean;
}

export const isMemoryInFlight = (m: Pick<Memory, 'enrichmentStatus' | 'isPending'>): boolean =>
  m.enrichmentStatus === 'submitting' || m.enrichmentStatus === 'processing'
  || (m.enrichmentStatus === undefined && m.isPending === true);

export const isMemoryFailed = (m: Pick<Memory, 'enrichmentStatus' | 'processingError'>): boolean =>
  m.enrichmentStatus === 'failed_submit' || m.enrichmentStatus === 'failed_server'
  || (m.enrichmentStatus === undefined && m.processingError === true);

// --- Related Memories ---

/** Server-side embedding model used for similarity (client matches locally). */
export const EMBEDDING_MODEL_ID = 'gemini-embedding-2';

export interface RelatedMemoryEntry {
  id: string;       // Related memory id
  score: number;    // Cosine similarity (vectors are unit-normalized)
}

export interface UploadProgress {
  status: 'uploading' | 'processing' | 'completed' | 'failed';
  bytesUploaded: number;
  totalBytes: number;
}

export enum ViewMode {
  FEED = 'FEED',
  RECALL = 'RECALL',
}

// --- Moments Feature Types ---

/**
 * A moment is a saved semantic search: a few terms the user entered. The terms
 * are read together into one intent vector (the moment's overall meaning) and
 * also embedded one by one, all with the same model as notes. Matching notes are computed on every
 * device from the synced note vectors (utils/momentMatching.ts) and are never
 * stored or synced themselves. A moment is fixed once created — to change its
 * terms, delete it and create a new one.
 */
/** One named section of a moment, proposed by the server model. */
export interface MomentAiSection {
  id: string;                     // Stable within the moment
  label: string;
  description: string;            // One sentence; sent back when sections are extended
}

/**
 * A moment's sections as last worked out by the server model, synced with the
 * moment so every device shows the same ones and none asks again needlessly.
 */
export interface MomentAiSections {
  /** Empty when the model was asked and found no worthwhile split. */
  sections: MomentAiSection[];
  /**
   * Where the model put each note it saw: note id to section id, or '' for a
   * note that fit none. Notes saved later are placed on the device.
   */
  assigned: Record<string, string>;
  generatedAt: number;
  /** Notes in the moment when this was generated. */
  noteCount: number;
  /** Notes left outside every section right after this was generated. */
  otherCount: number;
}

export interface Moment {
  id: string;                     // crypto.randomUUID(), stable across devices
  title: string;                  // Display title (the terms joined)
  terms: string[];                // Terms entered at creation, e.g. ["Singapore", "hawker food"]
  /**
   * One unit-normalized vector per term, from the server embedding model.
   * Absent while the moment is waiting to be embedded (created offline, or the
   * embed request failed) — the moment matches nothing until it's filled.
   */
  termVectors?: number[][];
  /**
   * One unit-normalized vector for the moment as a whole: the terms expanded
   * (server-side) into a note-shaped description of their combined theme.
   * Drives ranking; term vectors only add a small boost. Absent on moments
   * embedded before it existed — they match by terms alone until re-embedded.
   */
  intentVector?: number[];
  /**
   * Required keyword concepts, each a list of synonyms with its label first,
   * e.g. [["cafe", "café", "coffee shop"], ["bangalore", "bengaluru"]]. A note
   * must mention every concept to match (utils/keywordMatching.ts); vectors
   * then rank the matches. Absent on moments created before concepts existed
   * — they match by vectors alone until re-embedded.
   */
  concepts?: string[][];
  embeddingModel?: string;        // Model that produced termVectors / intentVector
  emoji?: string;                 // Picked from the server's emoji dictionary
  excludedNoteIds?: string[];     // Matched notes the user chose to hide
  /** Sections from the server model (utils/momentAiSections.ts). Absent until first asked for. */
  aiSections?: MomentAiSections;
  createdAt: number;
  updatedAt: number;
  isDeleted?: boolean;            // Soft-delete for multi-device sync (tombstone)
}
