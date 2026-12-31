
import { Memory, Moment, CalendarEvent, TodoItem } from '../types.ts';
import { encryptData, decryptData, decryptBatch, EncryptedPayload } from './encryptionService';
import { storage } from './platform';
import { isAttachmentDataMissing, restoreAttachmentData } from '../utils/attachmentUtils';

const DB_NAME = 'SaveItForL8rDB';
const STORE_NAME = 'memories';
const MOMENTS_STORE = 'moments';
// Removed in v6 (moments became vector matches; there's no synthesis to cache).
const LEGACY_MOMENT_SYNTHESIS_STORE = 'momentSyntheses';
const CALENDAR_EVENTS_STORE = 'calendarEvents';
const TODO_ITEMS_STORE = 'todoItems';
const DB_VERSION = 6;

// Singleton IndexedDB connection — avoids opening a new connection per operation.
// Under load (hundreds of memories, rapid saves during sync), this eliminates
// connection churn and prevents browser IDB connection pool exhaustion.
let cachedDB: IDBDatabase | null = null;
let dbOpenPromise: Promise<IDBDatabase> | null = null;

const openDB = (): Promise<IDBDatabase> => {
  if (cachedDB) return Promise.resolve(cachedDB);
  // Deduplicate concurrent open requests during startup
  if (dbOpenPromise) return dbOpenPromise;

  dbOpenPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const dbInstance = (event.target as IDBOpenDBRequest).result;
      if (!dbInstance.objectStoreNames.contains(STORE_NAME)) {
        dbInstance.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
      // v3: Replace rhythms + momentMeta with single moments store
      if (dbInstance.objectStoreNames.contains('rhythms')) {
        dbInstance.deleteObjectStore('rhythms');
      }
      if (dbInstance.objectStoreNames.contains('momentMeta')) {
        dbInstance.deleteObjectStore('momentMeta');
      }
      if (!dbInstance.objectStoreNames.contains(MOMENTS_STORE)) {
        dbInstance.createObjectStore(MOMENTS_STORE, { keyPath: 'id' });
      }
      // v4: Calendar events store with index on startDate for range queries
      if (!dbInstance.objectStoreNames.contains(CALENDAR_EVENTS_STORE)) {
        const eventStore = dbInstance.createObjectStore(CALENDAR_EVENTS_STORE, { keyPath: 'id' });
        eventStore.createIndex('startDate', 'startDate', { unique: false });
        eventStore.createIndex('memoryId', 'memoryId', { unique: false });
      }
      // v5: Todo items store for action items extracted from notes
      if (!dbInstance.objectStoreNames.contains(TODO_ITEMS_STORE)) {
        const todoStore = dbInstance.createObjectStore(TODO_ITEMS_STORE, { keyPath: 'id' });
        todoStore.createIndex('memoryId', 'memoryId', { unique: false });
      }
      // v6: Moments no longer have an AI synthesis — drop its cache store
      if (dbInstance.objectStoreNames.contains(LEGACY_MOMENT_SYNTHESIS_STORE)) {
        dbInstance.deleteObjectStore(LEGACY_MOMENT_SYNTHESIS_STORE);
      }
    };

    request.onsuccess = () => {
      cachedDB = request.result;
      cachedDB.onclose = () => { cachedDB = null; };
      cachedDB.onversionchange = () => { cachedDB?.close(); cachedDB = null; };
      dbOpenPromise = null;
      resolve(cachedDB);
    };
    request.onerror = () => {
      dbOpenPromise = null;
      reject(request.error);
    };
  });

  return dbOpenPromise;
};

// Helper: Ensure a Memory always has valid required fields after deserialization.
// Data from IndexedDB, Google Drive sync, or older app versions may have
// null/undefined tags (or other missing fields). This prevents runtime crashes
// like "null is not an object (evaluating 'c.tags.map')" on iOS standalone PWA.
export const normalizeMemory = (memory: Memory): Memory => {
  if (!Array.isArray(memory.tags)) {
    memory.tags = [];
  }
  // Backfill enrichmentStatus from legacy booleans on first read.
  // Records written by older clients (IndexedDB, Drive sync) will have
  // isPending/processingError but no enrichmentStatus.
  if (memory.enrichmentStatus === undefined) {
    if (memory.processingError) {
      // Legacy `processingError` never distinguished submit-fail from
      // server-fail; default to failed_submit so the user can retry.
      memory.enrichmentStatus = 'failed_submit';
    } else if (memory.isPending) {
      // Safer default than 'submitting' — assume server has it.
      memory.enrichmentStatus = 'processing';
    } else if (memory.enrichment) {
      memory.enrichmentStatus = 'completed';
    }
  }
  // Mirror back to legacy fields so any reader still using them sees
  // consistent state. Drop these mirrors after one release cycle.
  memory.isPending = memory.enrichmentStatus === 'submitting' || memory.enrichmentStatus === 'processing';
  memory.processingError = memory.enrichmentStatus === 'failed_submit' || memory.enrichmentStatus === 'failed_server';
  // Drop fields from the retired agentic moments flow (web facts the agent
  // saved onto notes, and server-side moment matches). Moments now match notes
  // locally by vector similarity.
  if (memory.enrichment) {
    const legacy = memory.enrichment as Record<string, unknown>;
    if ('webAdditions' in legacy || 'matchedMomentIds' in legacy) {
      const { webAdditions: _w, matchedMomentIds: _m, ...rest } = legacy;
      memory.enrichment = rest as unknown as Memory['enrichment'];
    }
  }
  return memory;
};

// Fields only the retired agentic moments flow wrote. Stripped on read so
// legacy records (local, or downloaded from an older client) take the new shape.
const LEGACY_MOMENT_FIELDS = [
  'objective', 'refinedObjective', 'type', 'noteIds', 'lastSynthesizedAt',
  'inputHash', 'lastSeenInputHash', 'isPending', 'processingError',
  'pendingSynthesisHash', 'pendingSynthesisAt', 'needsAgenticRebuild',
] as const;

/**
 * Bring a stored/synced moment into the current shape. A legacy moment's
 * objective becomes its single term; it has no termVectors yet, so useMoments
 * embeds it (and re-syncs the clean record) on the next online load.
 */
const isValidAiSections = (value: unknown): boolean => {
  const s = value as Record<string, unknown> | null;
  if (!s || typeof s !== 'object') return false;
  if (!Array.isArray(s.sections) || !s.sections.every(
    x => x && typeof x === 'object' && typeof x.id === 'string' && x.id && typeof x.label === 'string' && x.label,
  )) return false;
  if (!s.assigned || typeof s.assigned !== 'object' || Array.isArray(s.assigned)) return false;
  if (!Object.values(s.assigned).every(v => typeof v === 'string')) return false;
  return [s.generatedAt, s.noteCount, s.otherCount].every(n => typeof n === 'number' && Number.isFinite(n));
};

export const normalizeMoment = (raw: Moment): Moment => {
  const legacy = raw as Moment & Record<string, unknown>;
  let terms = Array.isArray(raw.terms)
    ? raw.terms.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : [];
  if (terms.length === 0 && typeof legacy.objective === 'string' && legacy.objective.trim()) {
    terms = [legacy.objective.trim()];
  }
  const moment: Moment & Record<string, unknown> = { ...legacy, terms };
  for (const f of LEGACY_MOMENT_FIELDS) delete moment[f];
  if (!moment.title) moment.title = terms.join(', ');
  if (!Array.isArray(moment.termVectors) || moment.termVectors.length !== terms.length) {
    delete moment.termVectors;
    delete moment.intentVector;
    delete moment.embeddingModel;
  }
  if (
    moment.concepts !== undefined &&
    (!Array.isArray(moment.concepts) || moment.concepts.length === 0 ||
      !moment.concepts.every(c => Array.isArray(c) && c.length > 0 && c.every(w => typeof w === 'string')))
  ) {
    delete moment.concepts;
  }
  if (
    moment.intentVector !== undefined &&
    (!Array.isArray(moment.intentVector) || moment.intentVector.length === 0 ||
      !moment.intentVector.every(n => typeof n === 'number'))
  ) {
    delete moment.intentVector;
  }
  if (moment.excludedNoteIds !== undefined && !Array.isArray(moment.excludedNoteIds)) {
    delete moment.excludedNoteIds;
  }
  if (moment.aiSections !== undefined && !isValidAiSections(moment.aiSections)) {
    delete moment.aiSections;
  }
  return moment as Moment;
};

// Stand-in for a record whose ciphertext can't be read with the current key.
// The ciphertext stays in IndexedDB untouched; `_decryptFailed` keeps this
// stand-in from being saved over it or uploaded to Drive.
const undecryptablePlaceholder = (stored: StoredMemory): Memory => normalizeMemory({
  id: stored.id,
  timestamp: stored.timestamp,
  content: "Error: Could not decrypt memory.",
  tags: [],
  // failed_server (not failed_submit) so it isn't auto-retried when online.
  enrichmentStatus: 'failed_server',
  _decryptFailed: true,
});

// Helper: Convert StoredMemory to Application Memory
const rehydrateMemory = async (stored: StoredMemory): Promise<Memory> => {
  if (stored.encryptedData) {
    try {
      const decrypted = await decryptData(stored.encryptedData);
      return normalizeMemory({
        id: stored.id,
        timestamp: stored.timestamp,
        ...decrypted
      });
    } catch (e: any) {
      console.error(`Failed to decrypt memory ${stored.id}`, e);
      return undecryptablePlaceholder(stored);
    }
  }
  return normalizeMemory(stored as unknown as Memory);
};

export const getMemories = async (): Promise<Memory[]> => {
  try {
    const dbInstance = await openDB();
    const storedMemories = await new Promise<StoredMemory[]>((resolve, reject) => {
      const tx = dbInstance.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result as StoredMemory[]);
      request.onerror = () => reject(request.error);
    });

    // Batch decrypt all encrypted memories in the worker to avoid main-thread blocking
    const encrypted = storedMemories.filter(s => s.encryptedData);
    const unencrypted = storedMemories.filter(s => !s.encryptedData);

    let decryptedMap: Map<string, any> | undefined;
    if (encrypted.length > 0) {
      const payloads = encrypted.map(s => ({
        id: s.id,
        cipherText: s.encryptedData!.cipherText,
        iv: s.encryptedData!.iv,
      }));
      const results = await decryptBatch(payloads);
      decryptedMap = new Map(results.map(r => [r.id, r]));
    }

    const memories: Memory[] = [];
    for (const stored of storedMemories) {
      if (stored.encryptedData && decryptedMap) {
        const result = decryptedMap.get(stored.id);
        if (result?.data) {
          memories.push(normalizeMemory({ id: stored.id, timestamp: stored.timestamp, ...result.data }));
        } else {
          console.error(`Failed to decrypt memory ${stored.id}`, result?.error);
          memories.push(undecryptablePlaceholder(stored));
        }
      } else {
        memories.push(normalizeMemory(stored as unknown as Memory));
      }
    }

    return memories.sort((a, b) => b.timestamp - a.timestamp);
  } catch (error) {
    console.error("Storage Error:", error);
    return [];
  }
};

export const getMemory = async (id: string): Promise<Memory | null> => {
  try {
    const dbInstance = await openDB();
    const stored = await new Promise<StoredMemory>((resolve, reject) => {
      const tx = dbInstance.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const request = store.get(id);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
    if (!stored) return null;
    return await rehydrateMemory(stored);
  } catch (error) { return null; }
};

/**
 * Fetch one stored ciphertext, for checking that a key can read existing data
 * before it replaces the current one. Null when nothing encrypted is stored.
 */
export const getEncryptedSample = async (): Promise<EncryptedPayload | null> => {
  try {
    const dbInstance = await openDB();
    return await new Promise<EncryptedPayload | null>((resolve, reject) => {
      const tx = dbInstance.transaction(STORE_NAME, 'readonly');
      const request = tx.objectStore(STORE_NAME).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(null);
        const stored = cursor.value as StoredMemory;
        if (stored.encryptedData) return resolve(stored.encryptedData);
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error('Failed to read an encrypted sample', error);
    return null;
  }
};

/**
 * A note shown while a sync is still downloading has its attachment bytes
 * blanked (`_attachmentsDeferred`). If such a copy reaches a save, put the
 * stored bytes back so the blanks never replace the real data.
 */
const withStoredAttachmentData = async (memory: Memory): Promise<Memory> => {
  const blankAttachments = memory.attachments?.some(isAttachmentDataMissing) ?? false;
  const blankImage = memory._attachmentsDeferred === true && memory.image === '';
  if (memory.isDeleted || (!blankAttachments && !blankImage)) return memory;
  const stored = await getMemory(memory.id);
  if (!stored || stored._decryptFailed) return memory;
  return {
    ...memory,
    attachments: restoreAttachmentData(memory.attachments, stored.attachments),
    ...(blankImage && stored.image ? { image: stored.image } : {}),
  };
};

export const saveMemory = async (input: Memory): Promise<void> => {
  const memory = await withStoredAttachmentData(input);
  // _attachmentsDeferred is a display flag and is never stored.
  const { id, timestamp, _decryptFailed, _attachmentsDeferred: _deferred, ...sensitiveData } = memory;
  // A decrypt-failure placeholder must never replace the stored ciphertext:
  // the real note is still in there and readable with the right key. Deleting
  // is the one write the user can still make to such a note.
  if (_decryptFailed && !memory.isDeleted) {
    throw new Error(`Refusing to overwrite undecryptable memory ${id}`);
  }
  const encryptedPayload = await encryptData(sensitiveData);
  const storedItem: StoredMemory = { id, timestamp, encryptedData: encryptedPayload };
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.put(storedItem); 
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const deleteMemory = async (id: string): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const updateMemoryTags = async (id: string, newTags: string[]): Promise<void> => {
  const memory = await getMemory(id);
  if (!memory) return;
  memory.tags = newTags;
  await saveMemory(memory);
};

/**
 * The retired on-device search index (local embedding model vectors and its
 * processing queue). Search now uses the synced server embeddings, so drop
 * the old database. Idempotent; a missing database is a no-op.
 */
export const LEGACY_SEARCH_DB_NAME = 'SaveItForL8rRAG';

export const deleteLegacySearchIndex = (): Promise<void> =>
  new Promise((resolve) => {
    try {
      const req = indexedDB.deleteDatabase(LEGACY_SEARCH_DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    } catch {
      resolve();
    }
  });

// --- Moments CRUD ---

export const getMoments = async (): Promise<Moment[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(MOMENTS_STORE, 'readonly');
      const store = tx.objectStore(MOMENTS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve((request.result as Moment[]).filter(m => !m.isDeleted).map(normalizeMoment));
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get moments:", error);
    return [];
  }
};

export const getAllMomentsIncludingDeleted = async (): Promise<Moment[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(MOMENTS_STORE, 'readonly');
      const store = tx.objectStore(MOMENTS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve((request.result as Moment[]).map(normalizeMoment));
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get all moments:", error);
    return [];
  }
};

export const saveMoment = async (moment: Moment): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(MOMENTS_STORE, 'readwrite');
    const store = tx.objectStore(MOMENTS_STORE);
    store.put(moment);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const getMoment = async (id: string): Promise<Moment | null> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(MOMENTS_STORE, 'readonly');
      const store = tx.objectStore(MOMENTS_STORE);
      const request = store.get(id);
      request.onsuccess = () => {
        const m = request.result as Moment | undefined;
        resolve(m ? normalizeMoment(m) : null);
      };
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error('Failed to get moment:', error);
    return null;
  }
};

export const deleteMomentHard = async (id: string): Promise<void> => {
  const dbInstance = await openDB();
  await new Promise<void>((resolve, reject) => {
    const tx = dbInstance.transaction(MOMENTS_STORE, 'readwrite');
    const store = tx.objectStore(MOMENTS_STORE);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

// --- CalendarEvent CRUD ---

export const getCalendarEvents = async (): Promise<CalendarEvent[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readonly');
      const store = tx.objectStore(CALENDAR_EVENTS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve((request.result as CalendarEvent[]).filter(e => !e.isDeleted));
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get calendar events:", error);
    return [];
  }
};

export const getAllCalendarEventsIncludingDeleted = async (): Promise<CalendarEvent[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readonly');
      const store = tx.objectStore(CALENDAR_EVENTS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result as CalendarEvent[]);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get all calendar events:", error);
    return [];
  }
};

export const saveCalendarEvent = async (event: CalendarEvent): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    store.put(event);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const saveCalendarEvents = async (events: CalendarEvent[]): Promise<void> => {
  if (events.length === 0) return;
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    for (const event of events) {
      store.put(event);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const getCalendarEventsByMemoryId = async (memoryId: string): Promise<CalendarEvent[]> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readonly');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    const index = store.index('memoryId');
    const request = index.getAll(IDBKeyRange.only(memoryId));
    request.onsuccess = () => resolve(request.result as CalendarEvent[]);
    request.onerror = () => reject(request.error);
  });
};

export const softDeleteCalendarEventsByMemoryId = async (memoryId: string): Promise<CalendarEvent[]> => {
  const events = await getCalendarEventsByMemoryId(memoryId);
  if (events.length === 0) return [];
  const now = Date.now();
  const tombstones = events.map(e => ({ ...e, isDeleted: true, updatedAt: now }));
  await saveCalendarEvents(tombstones);
  return tombstones;
};

/**
 * Atomically replace all calendar events for a memory: soft-delete existing
 * events and save new ones in a single IDB transaction. This prevents data
 * loss if the save step were to fail after a non-atomic soft-delete.
 *
 * Returns the tombstones of the old events (for sync).
 */
export const replaceCalendarEventsForMemory = async (
  memoryId: string,
  newEvents: CalendarEvent[],
): Promise<CalendarEvent[]> => {
  const dbInstance = await openDB();
  const now = Date.now();

  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    const index = store.index('memoryId');

    const tombstones: CalendarEvent[] = [];

    // Phase 1: read existing events for this memory and tombstone them
    const cursorReq = index.openCursor(IDBKeyRange.only(memoryId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const existing = cursor.value as CalendarEvent;
        const tombstone: CalendarEvent = { ...existing, isDeleted: true, updatedAt: now };
        tombstones.push(tombstone);
        cursor.update(tombstone);
        cursor.continue();
      } else {
        // Phase 2: cursor exhausted — write all new events in the same tx
        for (const event of newEvents) {
          store.put(event);
        }
      }
    };

    tx.oncomplete = () => resolve(tombstones);
    tx.onerror = () => reject(tx.error);
  });
};

export const deleteCalendarEventsByMemoryId = async (memoryId: string): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    const index = store.index('memoryId');
    const request = index.openCursor(IDBKeyRange.only(memoryId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const deleteCalendarEventHard = async (id: string): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(CALENDAR_EVENTS_STORE, 'readwrite');
    const store = tx.objectStore(CALENDAR_EVENTS_STORE);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

// --- TodoItem CRUD ---

export const getTodoItems = async (): Promise<TodoItem[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readonly');
      const store = tx.objectStore(TODO_ITEMS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve((request.result as TodoItem[]).filter(item => !item.isDeleted));
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get todo items:", error);
    return [];
  }
};

export const getAllTodoItemsIncludingDeleted = async (): Promise<TodoItem[]> => {
  try {
    const dbInstance = await openDB();
    return new Promise((resolve, reject) => {
      const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readonly');
      const store = tx.objectStore(TODO_ITEMS_STORE);
      const request = store.getAll();
      request.onsuccess = () => resolve(request.result as TodoItem[]);
      request.onerror = () => reject(request.error);
    });
  } catch (error) {
    console.error("Failed to get all todo items:", error);
    return [];
  }
};

export const saveTodoItems = async (items: TodoItem[]): Promise<void> => {
  if (items.length === 0) return;
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    for (const item of items) {
      store.put(item);
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const updateTodoItem = async (item: TodoItem): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    store.put(item);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const getTodoItemsByMemoryId = async (memoryId: string): Promise<TodoItem[]> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readonly');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    const index = store.index('memoryId');
    const request = index.getAll(IDBKeyRange.only(memoryId));
    request.onsuccess = () => resolve(request.result as TodoItem[]);
    request.onerror = () => reject(request.error);
  });
};

export const softDeleteTodoItemsByMemoryId = async (memoryId: string): Promise<TodoItem[]> => {
  const items = await getTodoItemsByMemoryId(memoryId);
  if (items.length === 0) return [];
  const now = Date.now();
  const tombstones = items.map(item => ({ ...item, isDeleted: true, updatedAt: now }));
  await saveTodoItems(tombstones);
  return tombstones;
};

export const replaceTodoItemsForMemory = async (
  memoryId: string,
  newItems: TodoItem[],
): Promise<{ tombstones: TodoItem[]; preserved: TodoItem[] }> => {
  const dbInstance = await openDB();
  const now = Date.now();

  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    const index = store.index('memoryId');

    const tombstones: TodoItem[] = [];
    const preserved: TodoItem[] = [];

    const cursorReq = index.openCursor(IDBKeyRange.only(memoryId));
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        const existing = cursor.value as TodoItem;
        // Skip already-deleted items — don't resurrect them
        if (existing.isDeleted) {
          // no-op: leave tombstone as-is
        } else if (existing.isDismissed || existing.isCompleted) {
          // Preserve dismissed and completed items — don't tombstone them
          preserved.push(existing);
        } else {
          const tombstone: TodoItem = { ...existing, isDeleted: true, updatedAt: now };
          tombstones.push(tombstone);
          cursor.update(tombstone);
        }
        cursor.continue();
      } else {
        for (const item of newItems) {
          store.put(item);
        }
      }
    };

    tx.oncomplete = () => resolve({ tombstones, preserved });
    tx.onerror = () => reject(tx.error);
  });
};

export const deleteTodoItemsByMemoryId = async (memoryId: string): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    const index = store.index('memoryId');
    const request = index.openCursor(IDBKeyRange.only(memoryId));
    request.onsuccess = () => {
      const cursor = request.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      }
    };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const deleteTodoItemHard = async (id: string): Promise<void> => {
  const dbInstance = await openDB();
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(TODO_ITEMS_STORE, 'readwrite');
    const store = tx.objectStore(TODO_ITEMS_STORE);
    store.delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
};

export const factoryReset = async () => {
    try {
        console.log("Starting Factory Reset...");
        // Close the singleton IDB connection so deleteDatabase can proceed
        try { cachedDB?.close(); } catch (e) { console.warn('[FactoryReset] Main DB close failed (non-fatal):', e); } finally { cachedDB = null; dbOpenPromise = null; }

        if ('serviceWorker' in navigator) {
            const registrations = await navigator.serviceWorker.getRegistrations();
            for (const registration of registrations) { await registration.unregister(); }
        }

        if ('caches' in window) {
            const keys = await caches.keys();
            await Promise.all(keys.map(key => caches.delete(key)));
        }

        localStorage.clear();

        // Clear ALL Capacitor Preferences (native) — localStorage.clear() only
        // covers web storage, not Capacitor Preferences used on native.
        // Using storage.clear() instead of selective key removal ensures no
        // stale state (e.g. pkce_verifier, sync snapshots) survives the reset,
        // which could corrupt subsequent auth flows on Android.
        try {
            await storage.clear();
        } catch (e) {
            console.warn('Failed to clear native preferences:', e);
        }

        const dbsToReset = [
            { name: 'SaveItForL8rDB', stores: ['memories', 'moments', 'calendarEvents', 'todoItems'] },
            { name: 'auth_db', stores: ['tokens'] },
            { name: 'saveitforl8r-share', stores: ['shares'] }
        ];

        for (const dbConfig of dbsToReset) {
            const dbName = dbConfig.name;
            try {
                const reqOpen = indexedDB.open(dbName);
                await new Promise((resolve) => {
                    reqOpen.onsuccess = (e) => {
                        const dbConn = (e.target as IDBOpenDBRequest).result;
                        const existingStores = Array.from(dbConn.objectStoreNames);
                        if (existingStores.length > 0) {
                            try {
                                const tx = dbConn.transaction(existingStores, 'readwrite');
                                existingStores.forEach(store => {
                                    if (dbConfig.stores.includes(store)) tx.objectStore(store).clear();
                                });
                                tx.oncomplete = () => { dbConn.close(); resolve(null); };
                            } catch (err) { dbConn.close(); resolve(null); }
                        } else { dbConn.close(); resolve(null); }
                    };
                    reqOpen.onerror = () => resolve(null);
                });
                indexedDB.deleteDatabase(dbName);
            } catch (e) { console.error(`Failed to reset DB ${dbName}`, e); }
        }

        window.location.href = window.location.origin + '/?reset=' + Date.now();
    } catch (error) {
        console.error("Factory Reset Failed:", error);
        alert("Reset failed. Please clear browser data manually.");
    }
};

interface StoredMemory {
  id: string;
  timestamp: number;
  encryptedData?: EncryptedPayload;
  content?: string;
  image?: string;
  attachments?: any[];
  location?: any;
  enrichment?: any;
  tags?: string[];
  enrichmentStatus?: string;
  isPending?: boolean;
  isDeleting?: boolean;
  processingError?: boolean;
}
