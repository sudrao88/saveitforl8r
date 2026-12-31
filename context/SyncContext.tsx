import React, { createContext, useContext, useState, useCallback, ReactNode, useRef, useEffect } from 'react';
import { getMemories, getMemory, saveMemory, deleteMemory, reconcileEmbeddings, getAllMomentsIncludingDeleted, saveMoment, deleteMomentHard, getAllCalendarEventsIncludingDeleted, saveCalendarEvent, deleteCalendarEventHard, getAllTodoItemsIncludingDeleted, updateTodoItem, deleteTodoItemHard, normalizeMemory } from '../services/storageService';

import {
    listAllFiles,
    downloadFilesStreaming,
    uploadFile,
    uploadMultipleFiles,
    findFileByName,
    findAllFilesByName,
    cleanupFilesByName,
    deleteFileById,
    isLinked as checkIsLinked,
    deleteRemoteNote,
    type DriveFile,
} from '../services/googleDriveService';
import { Memory, Attachment, Moment, CalendarEvent, TodoItem } from '../types';
import { useAuth } from '../hooks/useAuth';
import { storage } from '../services/platform';
import { SNAPSHOT_KEY, LAST_SYNC_KEY, ensureSyncStateOwner, resetSyncState } from '../services/syncState';
import { enqueue as bgSyncEnqueue, peekAll as bgSyncPeekAll, remove as bgSyncRemove } from '../services/backgroundSyncQueue';
import { startForegroundSync, updateForegroundSyncProgress, stopForegroundSync } from '../services/nativeBackgroundSync';

type SyncStatus = 'syncing' | 'synced' | 'error';

interface SyncContextType {
  isSyncing: boolean;
  isSyncingDownload: boolean;
  syncError: string | null;
  sync: (forceFullSync?: boolean) => Promise<void>;
  syncFile: (memory: Memory) => Promise<void>;
  syncMoment: (moment: Moment) => Promise<void>;
  syncCalendarEvents: (events: CalendarEvent[]) => Promise<void>;
  syncTodoItems: (items: TodoItem[]) => Promise<void>;
  retrySyncFile: (memoryId: string) => Promise<void>;
  getSyncStatusMap: () => Map<string, SyncStatus>;
  syncStatusVersion: number;
  pendingCount: number;
  setOnSyncProgress: (cb: (() => void) | undefined) => void;
  setOnMemorySynced: (cb: ((memory: Memory) => void) | undefined) => void;
}

const SyncContext = createContext<SyncContextType | undefined>(undefined);

// One-time marker: pre-v113 builds shipped uploadFile without
// `fields=modifiedTime`, so every single-file/moment/event/todo upload silently
// left the snapshot stale. The old code self-healed via a second listAllFiles
// at the end of every sync; v113 removed that, which means the inherited stale
// snapshot keeps re-downloading forever. This marker triggers a one-shot
// rebuild of the snapshot from Drive's current state — without re-downloading
// content, since the local copies were kept in sync all along.
const SNAPSHOT_MIGRATION_KEY = 'gdrive_snapshot_migration_v113';
const SYNC_DEBOUNCE_MS = 2000;
const PERIODIC_SYNC_INTERVAL_MS = 5 * 60 * 1000;      // 5 minutes (foreground)
const BACKGROUND_SYNC_INTERVAL_MS = 15 * 60 * 1000;   // 15 minutes (backgrounded tab)
const STALE_SYNC_THRESHOLD_MS = 2 * 60 * 1000;        // 2 minutes

/**
 * Shape a moment for upload to Drive. Builds from before the vector-matching
 * rewrite read `noteIds`, `objective` and `type` unconditionally, so a device
 * that hasn't updated yet would crash on a moment without them. Add inert
 * values for those fields; current clients strip them on read
 * (normalizeMoment). Safe to drop once old builds are gone.
 */
const toDriveMoment = (moment: Moment): Moment => ({
    objective: (moment.terms || []).join(', '),
    type: 'general',
    noteIds: [],
    ...moment,
} as Moment);

// ---- Shared Execution Logic ----

interface ExecuteSyncCallbacks {
    onProgress?: () => void;
    onMemorySynced?: (memory: Memory) => void;
}

const executeSyncPlan = async (
    plan: SyncPlan,
    remoteMap: Map<string, DriveFile>,
    callbacks?: ExecuteSyncCallbacks
): Promise<{ errors: string[]; uploadSucceeded: Array<{ filename: string; modifiedTime: string }> }> => {
    const errors: string[] = [];
    const { onProgress, onMemorySynced } = callbacks || {};

    /** Call onProgress after awaiting the given promise. */
    const withProgress = async <T,>(promise: Promise<T>): Promise<T> => {
        const result = await promise;
        onProgress?.();
        return result;
    };

    // Build a lookup from fileId → DownloadItem for use in the streaming callback
    const downloadItemByFileId = new Map(plan.toDownload.map(d => [d.fileId, d]));

    // Memories whose attachments were deferred — full versions emitted after download phase
    const deferredAttachmentMemories: Memory[] = [];

    // Stream-download and process each file immediately as it arrives,
    // rather than buffering all downloads in memory first. This lets
    // the UI render cards incrementally as they sync.
    const fileIdsToDownload = plan.toDownload.map(d => d.fileId);
    const { failures: dlFailures } = await downloadFilesStreaming(
        fileIdsToDownload,
        async (fileId: string, content: any) => {
            const item = downloadItemByFileId.get(fileId);
            if (!item) return;

            try {
                // Handle calendar event files
                if (item.noteId.startsWith('event-')) {
                    const eventContent = content as unknown as CalendarEvent;
                    const verifiedEventId = item.noteId.replace('event-', '');
                    const safeEvent: CalendarEvent = { ...eventContent, id: verifiedEventId };
                    if (item.localCalendarEvent) {
                        if (safeEvent.updatedAt > item.localCalendarEvent.updatedAt) {
                            if (safeEvent.isDeleted) {
                                // Local delete is not wrapped in withProgress
                                // because the toDeleteRemote loop fires
                                // onProgress for this same logical item.
                                await deleteCalendarEventHard(verifiedEventId);
                                plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                            } else {
                                await withProgress(saveCalendarEvent(safeEvent));
                            }
                        } else if (item.localCalendarEvent.updatedAt > safeEvent.updatedAt) {
                            plan.toUpload.push({
                                noteId: item.noteId,
                                memory: item.localCalendarEvent,
                                remoteFileId: item.fileId
                            });
                        }
                    } else {
                        if (safeEvent.isDeleted) {
                            // Tombstone with no local consumer — clean it up
                            // from Drive so it doesn't fall through every sync.
                            await deleteCalendarEventHard(verifiedEventId);
                            plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                        } else {
                            await withProgress(saveCalendarEvent(safeEvent));
                        }
                    }
                    return;
                }

                // Handle todo item files
                if (item.noteId.startsWith('todo-')) {
                    const todoContent = content as unknown as TodoItem;
                    const verifiedTodoId = item.noteId.replace('todo-', '');
                    const safeTodo: TodoItem = { ...todoContent, id: verifiedTodoId };
                    if (item.localTodoItem) {
                        if (safeTodo.updatedAt > item.localTodoItem.updatedAt) {
                            if (safeTodo.isDeleted) {
                                await deleteTodoItemHard(verifiedTodoId);
                                plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                            } else {
                                await withProgress(updateTodoItem(safeTodo));
                            }
                        } else if (item.localTodoItem.updatedAt > safeTodo.updatedAt) {
                            plan.toUpload.push({
                                noteId: item.noteId,
                                memory: item.localTodoItem,
                                remoteFileId: item.fileId
                            });
                        }
                    } else {
                        if (safeTodo.isDeleted) {
                            await deleteTodoItemHard(verifiedTodoId);
                            plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                        } else {
                            await withProgress(updateTodoItem(safeTodo));
                        }
                    }
                    return;
                }

                // Handle moment files with proper conflict resolution.
                // Tombstones are authoritative: a remote `isDeleted` always wins,
                // even if the local copy has a newer updatedAt. Otherwise the
                // local timestamp gets bumped by background activity (e.g.
                // embedding finishing, a note being hidden) and the deletion
                // would be silently discarded — then the alive local copy is
                // re-uploaded, resurrecting the moment on every device.
                if (item.noteId.startsWith('moment-')) {
                    const momentContent = content as unknown as Moment;
                    const verifiedMomentId = item.noteId.replace('moment-', '');
                    const safeMoment: Moment = { ...momentContent, id: verifiedMomentId };
                    if (safeMoment.isDeleted) {
                        // Local delete bypasses withProgress because the
                        // toDeleteRemote loop fires onProgress for this same
                        // logical item. Otherwise syncedCount overshoots
                        // totalSyncItems.
                        await deleteMomentHard(verifiedMomentId);
                        plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                    } else if (item.localMoment) {
                        if (safeMoment.updatedAt > item.localMoment.updatedAt) {
                            await withProgress(saveMoment(safeMoment));
                        } else if (item.localMoment.updatedAt > safeMoment.updatedAt) {
                            plan.toUpload.push({
                                noteId: item.noteId,
                                memory: item.localMoment,
                                remoteFileId: item.fileId
                            });
                        }
                    } else {
                        await withProgress(saveMoment(safeMoment));
                    }
                    return;
                }

                // --- Memory files ---

                // Self-heal invalid timestamps
                if (typeof content.timestamp !== 'number' || !isFinite(content.timestamp) || content.timestamp <= 0) {
                    let healed = item.local?.timestamp;
                    if (typeof healed !== 'number' || !isFinite(healed) || healed <= 0) {
                        healed = Date.now();
                    }
                    console.warn(`[Sync] Healing memory ${item.noteId}: invalid timestamp ${content.timestamp} → ${healed}`);
                    content.timestamp = healed;
                    plan.toUpload.push({ noteId: item.noteId, memory: content, remoteFileId: item.fileId });
                }

                // Backfill enrichmentStatus for records written by older clients
                // before this field existed. Without this, sync-downloaded legacy
                // records skip the read-time migration in storageService and land
                // in IDB + React state with enrichmentStatus undefined, breaking
                // strict-equality checks (icon rendering, online auto-retry).
                content = normalizeMemory(content);

                // Remote tombstone with no local copy: there's nothing to delete
                // locally and the tombstone has no consumer here. Pre-cleanup
                // builds left these on Drive indefinitely (handleDelete in
                // useMemories.ts uploaded the tombstone, but the next sync's
                // listAllFiles kept seeing it). Schedule a Drive deletion so
                // it stops falling through the snapshot/hasLocal check every
                // launch and re-downloading.
                if (content.isDeleted && !item.local) {
                    plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                    return;
                }

                const shouldSave = item.local
                    ? content.timestamp > item.local.timestamp
                    : !content.isDeleted;

                const shouldUploadLocal = item.local && item.local.timestamp > content.timestamp;

                if (shouldUploadLocal) {
                    plan.toUpload.push({
                        noteId: item.noteId,
                        memory: item.local!,
                        remoteFileId: item.fileId
                    });
                } else if (shouldSave) {
                    if (content.isDeleted) {
                        // Local delete bypasses withProgress because the
                        // toDeleteRemote loop fires onProgress for this same
                        // logical item. Otherwise syncedCount overshoots
                        // totalSyncItems.
                        await deleteMemory(item.noteId);
                        plan.toDeleteRemote.push({ noteId: item.noteId, fileId: item.fileId });
                    } else {
                        // Save full memory to IDB
                        await withProgress(saveMemory(content));

                        // Emit lightweight version (without attachment data) to UI
                        // so the card renders immediately with textual info.
                        // Attachment data will be emitted after the download phase.
                        const hasAttachments = (content.attachments?.length > 0) || content.image;
                        if (onMemorySynced) {
                            if (hasAttachments) {
                                const lightMemory: Memory = {
                                    ...content,
                                    attachments: content.attachments?.map((a: Attachment) => ({
                                        ...a, data: ''
                                    })) || [],
                                    image: content.image ? '' : undefined,
                                    _attachmentsDeferred: true,
                                };
                                onMemorySynced(lightMemory);
                                deferredAttachmentMemories.push(content);
                            } else {
                                onMemorySynced(content);
                            }
                        }
                    }
                }

            } catch (e) {
                console.error(`[Sync] Process download failed for ${item.noteId}:`, e);
                errors.push(item.noteId);
            }
        }
    );

    // Record download failures
    const dlFailureSet = new Set(dlFailures);
    for (const item of plan.toDownload) {
        if (dlFailureSet.has(item.fileId)) {
            errors.push(item.noteId);
        }
    }

    // Emit full memories (with attachments) for deferred items now that
    // the download phase is complete. Batched to avoid per-card re-renders.
    if (onMemorySynced && deferredAttachmentMemories.length > 0) {
        for (const fullMemory of deferredAttachmentMemories) {
            onMemorySynced(fullMemory);
        }
    }

    const uploadItems: Array<{ filename: string; content: Memory | Moment | CalendarEvent | TodoItem; existingFileId?: string }> = plan.toUpload.map(u => ({
        filename: `${u.noteId}.json`,
        content: u.noteId.startsWith('moment-') ? toDriveMoment(u.memory as Moment) : u.memory,
        existingFileId: u.remoteFileId
    }));

    const { failures: upFailures, succeeded: upSucceeded } = await uploadMultipleFiles(uploadItems);
    // Report progress for each upload (successful or not)
    for (let i = 0; i < uploadItems.length; i++) onProgress?.();
    errors.push(...upFailures.map(f => f.replace('.json', '')));

    // Queue failed uploads for Background Sync retry (best-effort)
    for (const failedFilename of upFailures) {
        try {
            const failedItem = uploadItems.find(item => item.filename === failedFilename);
            if (failedItem) {
                await bgSyncEnqueue({
                    type: 'sync-drive',
                    payload: {
                        noteId: failedFilename.replace('.json', ''),
                        filename: failedItem.filename,
                        content: failedItem.content,
                        existingFileId: failedItem.existingFileId,
                    },
                });
            }
        } catch {
            // Background Sync queue is best-effort, don't fail the sync
        }
    }

    // toDeleteRemote contains canonical file IDs plus any duplicate file IDs
    // discovered during planning (see pushDeleteRemote in doDeltaSync), and
    // legacy moment-synthesis files queued for removal by the planner, so this
    // loop stays a pure execution engine without extra Drive lookups.
    for (const item of plan.toDeleteRemote) {
        try {
            await deleteFileById(item.fileId);
        } catch (e) {
            console.error(`[Sync] Failed to delete remote file for ${item.noteId}:`, e);
            errors.push(item.noteId);
        }
        onProgress?.();
    }

    for (const id of [...plan.toHardDeleteLocal, ...plan.toDeleteLocal]) {
        try {
            if (id.startsWith('todo-')) {
                await deleteTodoItemHard(id.replace('todo-', ''));
            } else if (id.startsWith('event-')) {
                await deleteCalendarEventHard(id.replace('event-', ''));
            } else if (id.startsWith('moment-')) {
                await deleteMomentHard(id.replace('moment-', ''));
            } else {
                await deleteMemory(id);
            }
        } catch (e) { errors.push(id); }
    }

    return { errors, uploadSucceeded: upSucceeded };
};

// ---- Sync Plan Types ----

interface DownloadItem {
    noteId: string;
    fileId: string;
    local?: Memory;
    localMoment?: Moment;
    localCalendarEvent?: CalendarEvent;
    localTodoItem?: TodoItem;
}

interface UploadItem {
    noteId: string;
    memory: Memory | Moment | CalendarEvent | TodoItem;
    remoteFileId?: string;
}

interface DeleteRemoteItem {
    noteId: string;
    fileId: string;
}

interface SyncPlan {
    toDownload: DownloadItem[];
    toUpload: UploadItem[];
    toDeleteLocal: string[];
    toDeleteRemote: DeleteRemoteItem[];
    toHardDeleteLocal: string[];
}

export const SyncProvider: React.FC<{ children: ReactNode }> = ({ children }) => {
  const [isSyncing, setIsSyncing] = useState(false);
  const [isSyncingDownload, setIsSyncingDownload] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [syncStatusVersion, setSyncStatusVersion] = useState(0);

  const { authStatus, getAccessToken } = useAuth();
  const isSyncingRef = useRef(false);
  const debounceTimerRef = useRef<NodeJS.Timeout | null>(null);
  const syncStatusMapRef = useRef<Map<string, SyncStatus>>(new Map());
  const syncStatusTimersRef = useRef<Map<string, NodeJS.Timeout>>(new Map());
  const onSyncProgressRef = useRef<(() => void) | undefined>(undefined);
  const onMemorySyncedRef = useRef<((memory: Memory) => void) | undefined>(undefined);
  // Single-item syncs requested while another sync held the mutex. Keyed by id
  // so only the latest version of each item is sent once the mutex is free.
  const pendingMemorySyncsRef = useRef<Map<string, Memory>>(new Map());
  const pendingMomentSyncsRef = useRef<Map<string, Moment>>(new Map());
  const performSingleSyncRef = useRef<(memory: Memory) => Promise<void>>(async () => {});
  const performMomentSyncRef = useRef<(moment: Moment) => Promise<void>>(async () => {});

  const drainPendingSyncs = useCallback(async () => {
      if (isSyncingRef.current) return;
      const memories = Array.from(pendingMemorySyncsRef.current.values());
      const moments = Array.from(pendingMomentSyncsRef.current.values());
      pendingMemorySyncsRef.current.clear();
      pendingMomentSyncsRef.current.clear();
      // If another sync takes the mutex mid-drain, these calls re-queue the
      // item and that sync drains it when it finishes.
      for (const queued of memories) {
          try {
              // Send the note as it is stored now, not as it was when queued:
              // the sync that just finished may have deleted or replaced it.
              const stored = await getMemory(queued.id);
              // Gone locally: nothing to upload. A queued delete still runs,
              // to clear any copy left on Drive.
              if (!stored && !queued.isDeleted) continue;
              await performSingleSyncRef.current(stored ?? queued);
          } catch {
              // Already logged and surfaced via the note's sync status.
          }
      }
      for (const moment of moments) {
          await performMomentSyncRef.current(moment);
      }
  }, []);

  const setOnSyncProgress = useCallback((cb: (() => void) | undefined) => {
    onSyncProgressRef.current = cb;
  }, []);

  const setOnMemorySynced = useCallback((cb: ((memory: Memory) => void) | undefined) => {
    onMemorySyncedRef.current = cb;
  }, []);

  const updateSyncStatus = useCallback((noteId: string, status: SyncStatus) => {
      // Clear any existing auto-clear timer for this note
      const existingTimer = syncStatusTimersRef.current.get(noteId);
      if (existingTimer) clearTimeout(existingTimer);

      syncStatusMapRef.current.set(noteId, status);
      setSyncStatusVersion(v => v + 1);

      if (status === 'synced') {
          const timer = setTimeout(() => {
              syncStatusMapRef.current.delete(noteId);
              syncStatusTimersRef.current.delete(noteId);
              setSyncStatusVersion(v => v + 1);
          }, 5000);
          syncStatusTimersRef.current.set(noteId, timer);
      }
  }, []);

  const getSyncStatusMap = useCallback(() => syncStatusMapRef.current, []);

  const syncFileInternal = useCallback(async (memory: Memory) => {
      // Upload regardless of enrichment status. In-flight notes (submitting /
      // processing) and failed notes still represent user intent that must be
      // preserved on Drive — otherwise a note created via Android share intent
      // is lost if the user closes the app before enrichment completes (the
      // upload that would otherwise fire from onEnrichmentComplete never runs).
      // When enrichment eventually completes, the note is re-uploaded with the
      // enriched data; the duplicate write is a small bandwidth cost in
      // exchange for data safety.
      // A note we couldn't decrypt is a placeholder, not the note. Uploading it
      // would replace the good copy on Drive.
      if (memory._decryptFailed) return;
      try {
          const filename = `${memory.id}.json`;
          const remoteFile = await findFileByName(filename);
          const uploaded = await uploadFile(filename, memory, remoteFile?.id);

          if (uploaded?.modifiedTime) {
              const snapshotJSON = await storage.get(SNAPSHOT_KEY);
              const snapshot = snapshotJSON ? JSON.parse(snapshotJSON) : {};
              snapshot[memory.id] = uploaded.modifiedTime;
              await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
          }
      } catch (e) {
          console.error(`[Sync] Internal sync failed for ${memory.id}:`, e);
          throw e;
      }
  }, []);

  const syncMomentInternal = useCallback(async (moment: Moment) => {
      try {
          const snapshotJSON = await storage.get(SNAPSHOT_KEY);
          const snapshot = snapshotJSON ? JSON.parse(snapshotJSON) : {};

          const filename = `moment-${moment.id}.json`;
          const remoteFiles = await findAllFilesByName(filename);
          const primaryRemote = remoteFiles[0];

          // If the moment was previously synced (snapshot has an entry) but is
          // missing from Drive, another device has deleted it. Re-uploading
          // would resurrect it on every device. Instead, propagate the deletion
          // locally so a background update (e.g. embedding finishing) doesn't
          // bring it back from the dead.
          if (!primaryRemote && snapshot[`moment-${moment.id}`]) {
              await deleteMomentHard(moment.id);
              delete snapshot[`moment-${moment.id}`];
              await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
              return;
          }

          const uploadedMoment = await uploadFile(filename, toDriveMoment(moment), primaryRemote?.id);

          // Clean up duplicate moment files. Otherwise a delete could leave
          // an orphan that gets pulled back down by the next listAllFiles.
          for (let i = 1; i < remoteFiles.length; i++) {
              try {
                  await deleteFileById(remoteFiles[i].id);
              } catch (e) {
                  console.warn(`[Sync] Failed to remove duplicate moment ${remoteFiles[i].id}:`, e);
              }
          }

          if (uploadedMoment?.modifiedTime) {
              snapshot[`moment-${moment.id}`] = uploadedMoment.modifiedTime;
          }

          await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
      } catch (e) {
          console.error(`[Sync] Moment sync failed for ${moment.id}:`, e);
          throw e;
      }
  }, []);

  const doDeltaSync = useCallback(async (initialSnapshot: Record<string, string>, callbacks?: ExecuteSyncCallbacks) => {
    let previousSnapshot = initialSnapshot;
    // Recorded before local data is read: anything edited while this sync runs
    // has a later timestamp, so the next sync still sees it as changed.
    const syncStartedAt = Date.now();
    const localMemories = await getMemories();
    const localMap = new Map(localMemories.map(m => [m.id, m]));

    // Load local moments for sync
    const localMoments = await getAllMomentsIncludingDeleted();
    const localMomentMap = new Map(localMoments.map(m => [`moment-${m.id}`, m]));

    // Load local calendar events for sync
    const localCalendarEvents = await getAllCalendarEventsIncludingDeleted();
    const localEventMap = new Map(localCalendarEvents.map(e => [`event-${e.id}`, e]));

    // Load local todo items for sync
    const localTodoItems = await getAllTodoItemsIncludingDeleted();
    const localTodoMap = new Map(localTodoItems.map(t => [`todo-${t.id}`, t]));

    const remoteFiles = await listAllFiles();
    // Build remoteMap (first occurrence per name) and duplicatesByName (extras).
    // Drive permits multiple files with the same name; concurrent uploads from
    // different devices, or a POST-after-missed-lookup, can create duplicates.
    // The canonical entry drives planning; the extras get queued for deletion
    // alongside whatever fate befalls the canonical.
    const remoteMap = new Map<string, DriveFile>();
    const duplicatesByName = new Map<string, DriveFile[]>();
    for (const f of remoteFiles) {
        const noteId = f.name.replace('.json', '');
        if (!remoteMap.has(noteId)) {
            remoteMap.set(noteId, f);
        } else {
            const list = duplicatesByName.get(noteId) || [];
            list.push(f);
            duplicatesByName.set(noteId, list);
        }
    }

    // Drive is empty but the snapshot says several items we still hold used to
    // be there. That is what a wiped or replaced app-data folder looks like,
    // not a run of deletes from another device (each of those removes one
    // file). Treat Drive as unseen so local data is uploaded, not deleted.
    if (remoteFiles.length === 0) {
        const hasLiveLocal = (noteId: string): boolean => {
            const local =
                noteId.startsWith('event-') ? localEventMap.get(noteId) :
                noteId.startsWith('todo-') ? localTodoMap.get(noteId) :
                noteId.startsWith('moment-') ? localMomentMap.get(noteId) :
                localMap.get(noteId);
            return !!local && !local.isDeleted;
        };
        const wouldDeleteLocally = Object.keys(previousSnapshot).filter(hasLiveLocal).length;
        if (wouldDeleteLocally > 1) {
            console.warn(`[Sync] Drive is empty but ${wouldDeleteLocally} synced items exist locally; keeping local data`);
            await resetSyncState();
            previousSnapshot = {};
        }
    }

    const lastSyncTimeStr = await storage.get(LAST_SYNC_KEY);
    const lastSyncTime = parseInt(lastSyncTimeStr || '0');

    const plan: SyncPlan = {
        toDownload: [],
        toUpload: [],
        toDeleteLocal: [],
        toDeleteRemote: [],
        toHardDeleteLocal: [],
    };

    // Push a delete-remote entry plus any duplicates for the same logical id,
    // so executeSyncPlan can stay a simple execution engine without making
    // extra Drive lookups per item. Also scheduled when the entity is being
    // uploaded to a moment file — performMomentSync's cleanup covers that
    // path; here we only fan out on actual deletes.
    const pushDeleteRemote = (noteId: string, fileId: string) => {
        plan.toDeleteRemote.push({ noteId, fileId });
        const dups = duplicatesByName.get(noteId);
        if (dups) {
            for (const dup of dups) {
                plan.toDeleteRemote.push({ noteId, fileId: dup.id });
            }
        }
    };

    const handled = new Set<string>();

    for (const [noteId, remoteFile] of remoteMap.entries()) {
        if (previousSnapshot[noteId] && previousSnapshot[noteId] === remoteFile.modifiedTime) {
            // Snapshot says we already synced this version — but only trust
            // that if the local copy is still here. Capacitor Preferences
            // (snapshot backing store) is flushed on pause more reliably than
            // the WebView's IndexedDB WAL, so a process kill on Android can
            // leave the snapshot up-to-date while the IDB write is lost. If
            // we trusted the snapshot blindly the note would be invisible
            // until the user forced a full sync (which rebuilds the snapshot
            // from local data).
            // Legacy moment-synthesis files are never skipped: the branch
            // below removes them from Drive.
            const hasLocal =
                noteId.startsWith('event-') ? localEventMap.has(noteId) :
                noteId.startsWith('todo-') ? localTodoMap.has(noteId) :
                noteId.startsWith('moment-synthesis-') ? false :
                noteId.startsWith('moment-') ? localMomentMap.has(noteId) :
                localMap.has(noteId);
            if (hasLocal) continue;
        }

        handled.add(noteId);

        // Handle calendar event files
        if (noteId.startsWith('event-')) {
            const localEvent = localEventMap.get(noteId);
            if (localEvent?.isDeleted) {
                pushDeleteRemote(noteId, remoteFile.id);
                plan.toHardDeleteLocal.push(noteId);
            } else {
                plan.toDownload.push({ noteId, fileId: remoteFile.id, localCalendarEvent: localEvent });
            }
            continue;
        }

        // Handle todo item files
        if (noteId.startsWith('todo-')) {
            const localTodo = localTodoMap.get(noteId);
            if (localTodo?.isDeleted) {
                pushDeleteRemote(noteId, remoteFile.id);
                plan.toHardDeleteLocal.push(noteId);
            } else {
                plan.toDownload.push({ noteId, fileId: remoteFile.id, localTodoItem: localTodo });
            }
            continue;
        }

        // Legacy moment-synthesis files from the retired agentic moments flow
        // (moments are now local vector matches with nothing to synthesize).
        // Remove them from Drive; there's no local copy to touch.
        if (noteId.startsWith('moment-synthesis-')) {
            pushDeleteRemote(noteId, remoteFile.id);
            continue;
        }

        // Handle moment files separately
        if (noteId.startsWith('moment-')) {
            const localMoment = localMomentMap.get(noteId);
            if (localMoment?.isDeleted) {
                pushDeleteRemote(noteId, remoteFile.id);
                plan.toHardDeleteLocal.push(noteId);
            } else {
                plan.toDownload.push({ noteId, fileId: remoteFile.id, localMoment: localMoment });
            }
            continue;
        }

        const local = localMap.get(noteId);

        // Undecryptable local copy: leave both sides alone. The ciphertext may
        // become readable again once the right key is restored.
        if (local?._decryptFailed) continue;

        if (local?.isDeleted) {
            pushDeleteRemote(noteId, remoteFile.id);
            plan.toHardDeleteLocal.push(noteId);
        } else if (!local) {
            plan.toDownload.push({ noteId, fileId: remoteFile.id });
        } else {
            plan.toDownload.push({ noteId, fileId: remoteFile.id, local });
        }
    }

    for (const noteId of Object.keys(previousSnapshot)) {
        if (remoteMap.has(noteId)) continue;
        if (handled.has(noteId)) continue;

        handled.add(noteId);

        // Handle calendar event files that were removed from remote
        if (noteId.startsWith('event-')) {
            const localEvent = localEventMap.get(noteId);
            if (localEvent?.isDeleted) {
                plan.toHardDeleteLocal.push(noteId);
            } else if (localEvent) {
                plan.toDeleteLocal.push(noteId);
            }
            continue;
        }

        // Handle todo item files that were removed from remote
        if (noteId.startsWith('todo-')) {
            const localTodo = localTodoMap.get(noteId);
            if (localTodo?.isDeleted) {
                plan.toHardDeleteLocal.push(noteId);
            } else if (localTodo) {
                plan.toDeleteLocal.push(noteId);
            }
            continue;
        }

        // Legacy synthesis files have no local copy — nothing to clean up
        if (noteId.startsWith('moment-synthesis-')) continue;

        // Handle moments that were removed from remote
        if (noteId.startsWith('moment-')) {
            const localMoment = localMomentMap.get(noteId);
            if (localMoment?.isDeleted) {
                plan.toHardDeleteLocal.push(noteId);
            } else if (localMoment) {
                plan.toDeleteLocal.push(noteId);
            }
            continue;
        }

        const local = localMap.get(noteId);

        if (local?.isDeleted) {
            plan.toHardDeleteLocal.push(noteId);
        } else if (local) {
            plan.toDeleteLocal.push(noteId);
        }
    }

    for (const local of localMemories) {
        if (handled.has(local.id)) continue;
        if (local._decryptFailed) continue;

        if (local.isDeleted) {
            const remote = remoteMap.get(local.id);
            if (remote) {
                pushDeleteRemote(local.id, remote.id);
            }
            plan.toHardDeleteLocal.push(local.id);
            handled.add(local.id);
        } else if (local.timestamp > lastSyncTime || !previousSnapshot[local.id]) {
            // Upload if modified since last sync, or if never successfully synced (no snapshot entry)
            const remote = remoteMap.get(local.id);
            plan.toUpload.push({ noteId: local.id, memory: local, remoteFileId: remote?.id });
            handled.add(local.id);
        }
    }

    // Upload local moments that haven't been synced yet
    for (const moment of localMoments) {
        const key = `moment-${moment.id}`;
        if (handled.has(key)) continue;

        if (moment.isDeleted) {
            const remote = remoteMap.get(key);
            if (remote) {
                pushDeleteRemote(key, remote.id);
            }
            plan.toHardDeleteLocal.push(key);
            handled.add(key);
        } else if (moment.updatedAt > lastSyncTime || !previousSnapshot[key]) {
            const remote = remoteMap.get(key);
            plan.toUpload.push({ noteId: key, memory: moment, remoteFileId: remote?.id });
            handled.add(key);
        }
    }

    // Upload local calendar events that haven't been synced yet
    for (const event of localCalendarEvents) {
        const key = `event-${event.id}`;
        if (handled.has(key)) continue;

        if (event.isDeleted) {
            const remote = remoteMap.get(key);
            if (remote) {
                pushDeleteRemote(key, remote.id);
            }
            plan.toHardDeleteLocal.push(key);
            handled.add(key);
        } else if (event.updatedAt > lastSyncTime || !previousSnapshot[key]) {
            const remote = remoteMap.get(key);
            plan.toUpload.push({ noteId: key, memory: event, remoteFileId: remote?.id });
            handled.add(key);
        }
    }

    // Upload local todo items that haven't been synced yet
    for (const item of localTodoItems) {
        const key = `todo-${item.id}`;
        if (handled.has(key)) continue;

        if (item.isDeleted) {
            const remote = remoteMap.get(key);
            if (remote) {
                pushDeleteRemote(key, remote.id);
            }
            plan.toHardDeleteLocal.push(key);
            handled.add(key);
        } else if (item.updatedAt > lastSyncTime || !previousSnapshot[key]) {
            const remote = remoteMap.get(key);
            plan.toUpload.push({ noteId: key, memory: item, remoteFileId: remote?.id });
            handled.add(key);
        }
    }

    const totalSyncItems = plan.toDownload.length + plan.toUpload.length + plan.toDeleteRemote.length;
    if (totalSyncItems > 0) {
        await startForegroundSync(totalSyncItems);
    }
    let syncedCount = 0;
    const wrappedOnProgress = totalSyncItems > 0 ? () => {
        syncedCount++;
        updateForegroundSyncProgress(syncedCount, totalSyncItems);
        callbacks?.onProgress?.();
    } : callbacks?.onProgress;

    const { errors, uploadSucceeded } = await executeSyncPlan(plan, remoteMap, {
        onProgress: wrappedOnProgress,
        onMemorySynced: callbacks?.onMemorySynced,
    });

    // Build the next snapshot in-memory from data we already have, avoiding a
    // second listAllFiles round-trip. Start from `remoteMap` (which dedupes
    // multiple Drive files sharing the same name to the same canonical entry
    // the planner used) — this also pulls in any "phantom orphans" (files on
    // Drive missing from previousSnapshot) so they self-heal and don't fall
    // through again next launch. Then remove anything just deleted, and
    // overwrite with the modifiedTime values returned by uploadMultipleFiles.
    // Failed items are dropped so they retry on the next sync.
    const nextSnapshot: Record<string, string> = Object.fromEntries(
        Array.from(remoteMap.entries()).map(([noteId, f]) => [noteId, f.modifiedTime])
    );
    for (const item of plan.toDeleteRemote) {
        delete nextSnapshot[item.noteId];
    }
    for (const u of uploadSucceeded) {
        nextSnapshot[u.filename.replace('.json', '')] = u.modifiedTime;
    }
    const errorSet = new Set(errors);
    for (const id of errorSet) delete nextSnapshot[id];
    // A note this device can't decrypt was skipped, not synced. Keep it out of
    // the snapshot so its Drive copy is looked at again on every sync, and is
    // merged in as soon as the local copy becomes readable.
    for (const local of localMemories) {
        if (local._decryptFailed) delete nextSnapshot[local.id];
    }

    await storage.set(SNAPSHOT_KEY, JSON.stringify(nextSnapshot));

    if (errors.length === 0) {
        await storage.set(LAST_SYNC_KEY, syncStartedAt.toString());
    } else {
        console.error(`[Sync] ${errors.length} item(s) failed:`, errors);
        throw new Error(`Failed to sync ${errors.length} items`);
    }

  }, []);

  const performSync = useCallback(async (forceFullSync = false) => {
    // CRITICAL FIX: checkIsLinked is async, must await it!
    const linked = await checkIsLinked();
    if (isSyncingRef.current || !linked) {
        return;
    }

    if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
    }

    return new Promise<void>((resolve, reject) => {
        debounceTimerRef.current = setTimeout(async () => {
            // Re-check after debounce: a single-file sync may have started
            // during the debounce window, which would cause concurrent syncs.
            if (isSyncingRef.current) {
                resolve();
                return;
            }
            setIsSyncing(true);
            setIsSyncingDownload(true);
            isSyncingRef.current = true;
            setSyncError(null);

            try {
                await getAccessToken();
                await ensureSyncStateOwner();
                let previousSnapshot: Record<string, string> = {};
                try {
                    const snapshotJSON = await storage.get(SNAPSHOT_KEY);
                    previousSnapshot = JSON.parse(snapshotJSON || '{}');
                } catch (e) {
                    console.warn("[Sync] Snapshot corrupted, starting fresh");
                }

                // One-time migration: rewrite the snapshot from current Drive
                // truth without downloading content. This drops stale entries
                // left by pre-v113 single-file syncs (where uploadFile didn't
                // return modifiedTime, so the snapshot was never updated and
                // every launch re-downloaded the file). Local copies are kept
                // in sync via syncFile/syncMoment, so trusting them is safe;
                // doDeltaSync's hasLocal fallthrough still catches anything
                // that's genuinely missing locally and re-downloads it.
                if (!(await storage.get(SNAPSHOT_MIGRATION_KEY))) {
                    if (Object.keys(previousSnapshot).length === 0) {
                        // Fresh user with no snapshot: nothing to migrate.
                        await storage.set(SNAPSHOT_MIGRATION_KEY, 'true');
                    } else {
                        try {
                            const remoteFiles = await listAllFiles();
                            const rebuilt = Object.fromEntries(
                                remoteFiles.map(f => [f.name.replace('.json', ''), f.modifiedTime])
                            );
                            await storage.set(SNAPSHOT_KEY, JSON.stringify(rebuilt));
                            await storage.set(SNAPSHOT_MIGRATION_KEY, 'true');
                            previousSnapshot = rebuilt;
                            console.log('[Sync] One-time snapshot migration complete:', Object.keys(rebuilt).length, 'entries');
                        } catch (e) {
                            // Don't set the marker — retry on the next sync.
                            // Falls through to a normal sync using the stale
                            // snapshot for this launch only.
                            console.warn('[Sync] Snapshot migration failed; will retry on next sync:', e);
                        }
                    }
                }

                if (forceFullSync && Object.keys(previousSnapshot).length > 0) {
                    // Rebuild snapshot from local data: only keep entries for items
                    // that exist locally. Items missing locally (e.g. a note that
                    // failed to download previously) will be removed from the
                    // snapshot, causing them to be re-downloaded.
                    const localMemories = await getMemories();
                    const localMoments = await getAllMomentsIncludingDeleted();
                    const localEvents = await getAllCalendarEventsIncludingDeleted();
                    const localTodos = await getAllTodoItemsIncludingDeleted();

                    const localIds = new Set<string>([
                        ...localMemories.map(m => m.id),
                        ...localMoments.map(m => `moment-${m.id}`),
                        ...localEvents.map(e => `event-${e.id}`),
                        ...localTodos.map(t => `todo-${t.id}`),
                    ]);

                    const fullSnapshot = previousSnapshot;
                    previousSnapshot = Object.fromEntries(
                        Object.entries(fullSnapshot).filter(([noteId]) => localIds.has(noteId))
                    );
                }

                await doDeltaSync(previousSnapshot, {
                    onProgress: onSyncProgressRef.current,
                    onMemorySynced: onMemorySyncedRef.current,
                });
                reconcileEmbeddings().catch(e => console.error("[Sync] RAG Reconciliation failed:", e));
                resolve();
            } catch (e: any) {
                console.error('[Sync] Sync process failed:', e);
                let errorMessage = 'Sync failed';
                if (e.message?.includes('Unauthorized') || e.message?.includes('401')) {
                    errorMessage = 'Authentication expired. Please reconnect Drive.';
                } else if (e.message?.includes('Network')) {
                    errorMessage = 'Network error. Please check your connection.';
                }
                setSyncError(errorMessage);
                reject(e);
            } finally {
                await stopForegroundSync();
                setIsSyncing(false);
                setIsSyncingDownload(false);
                isSyncingRef.current = false;
                void drainPendingSyncs();
            }
        }, SYNC_DEBOUNCE_MS);
    });
  }, [doDeltaSync, getAccessToken, drainPendingSyncs]);

  const performMomentSync = useCallback(async (moment: Moment) => {
      const linked = await checkIsLinked();
      if (!linked) return;
      if (isSyncingRef.current) {
          pendingMomentSyncsRef.current.set(moment.id, moment);
          return;
      }

      // Tombstone path mirrors performSingleSync: hold the global sync mutex so
      // a manual delta sync can't run concurrently with the delete-from-Drive
      // sequence and re-download the moment from a duplicate file we haven't
      // gotten to yet. Non-deletion paths preserve the existing behavior so
      // parallel updates from removeNoteFromMoments still proceed.
      if (moment.isDeleted) {
          setIsSyncing(true);
          isSyncingRef.current = true;
      }

      try {
          await getAccessToken();
          await ensureSyncStateOwner();

          if (moment.isDeleted) {
              // Mirror the note deletion path (performSingleSync): delete the
              // remote files directly and hard-delete locally. The previous
              // approach uploaded the tombstone and waited for the next delta
              // sync to clean up — that left a window where a remote device
              // could push a local update with a higher updatedAt and override
              // the deletion, then re-upload it (resurrecting the moment on
              // the deleting device).
              //
              // Delete EVERY Drive file matching the moment name, not just
              // the first match. Drive permits duplicates, and concurrent
              // uploads (e.g. two devices both POSTing after a missed findFileByName)
              // can leave duplicates behind. If any survive, the next delta
              // sync's listAllFiles will pull one of them down and resurrect
              // the moment locally.
              await cleanupFilesByName(`moment-${moment.id}.json`);
              // Also remove a legacy synthesis file left by the retired agentic flow.
              await cleanupFilesByName(`moment-synthesis-${moment.id}.json`);

              await deleteMomentHard(moment.id);

              const snapshotJSON = await storage.get(SNAPSHOT_KEY);
              if (snapshotJSON) {
                  const snapshot = JSON.parse(snapshotJSON);
                  delete snapshot[`moment-${moment.id}`];
                  delete snapshot[`moment-synthesis-${moment.id}`];
                  await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
              }
              return;
          }

          await syncMomentInternal(moment);
      } catch (e: any) {
          console.error(`[Sync] Moment sync failed for ${moment.id}:`, e);
      } finally {
          if (moment.isDeleted) {
              setIsSyncing(false);
              isSyncingRef.current = false;
              void drainPendingSyncs();
          }
      }
  }, [syncMomentInternal, getAccessToken, drainPendingSyncs]);

  const performCalendarEventsSync = useCallback(async (events: CalendarEvent[]) => {
      const linked = await checkIsLinked();
      if (!linked || events.length === 0) return;

      try {
          await getAccessToken();
          await ensureSyncStateOwner();

          const snapshotJSON = await storage.get(SNAPSHOT_KEY);
          const snapshot = snapshotJSON ? JSON.parse(snapshotJSON) : {};

          const results = await Promise.all(
              events.map(async (event) => {
                  try {
                      const filename = `event-${event.id}.json`;
                      const remoteFile = await findFileByName(filename);
                      const uploaded = await uploadFile(filename, event, remoteFile?.id);
                      return { eventId: event.id, modifiedTime: uploaded?.modifiedTime };
                  } catch (e) {
                      console.error(`[Sync] Calendar event sync failed for ${event.id}:`, e);
                      return { eventId: event.id, modifiedTime: undefined };
                  }
              })
          );

          for (const result of results) {
              if (result.modifiedTime) {
                  snapshot[`event-${result.eventId}`] = result.modifiedTime;
              }
          }

          await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
      } catch (e: any) {
          console.error(`[Sync] Calendar events sync failed:`, e);
      }
  }, [getAccessToken]);

  const performTodoItemsSync = useCallback(async (items: TodoItem[]) => {
      const linked = await checkIsLinked();
      if (!linked || items.length === 0) return;

      try {
          await getAccessToken();
          await ensureSyncStateOwner();

          const snapshotJSON = await storage.get(SNAPSHOT_KEY);
          const snapshot = snapshotJSON ? JSON.parse(snapshotJSON) : {};

          const results = await Promise.all(
              items.map(async (item) => {
                  try {
                      const filename = `todo-${item.id}.json`;
                      const remoteFile = await findFileByName(filename);
                      const uploaded = await uploadFile(filename, item, remoteFile?.id);
                      return { itemId: item.id, modifiedTime: uploaded?.modifiedTime };
                  } catch (e) {
                      console.error(`[Sync] Todo item sync failed for ${item.id}:`, e);
                      return { itemId: item.id, modifiedTime: undefined };
                  }
              })
          );

          for (const result of results) {
              if (result.modifiedTime) {
                  snapshot[`todo-${result.itemId}`] = result.modifiedTime;
              }
          }

          await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
      } catch (e: any) {
          console.error(`[Sync] Todo items sync failed:`, e);
      }
  }, [getAccessToken]);

  const performSingleSync = useCallback(async (memory: Memory) => {
      const linked = await checkIsLinked();
      if (!linked) return;
      if (isSyncingRef.current) {
          // Don't drop it: the running sync planned from data read before this
          // change, so it won't upload it. Send it when the mutex is free.
          pendingMemorySyncsRef.current.set(memory.id, memory);
          return;
      }

      updateSyncStatus(memory.id, 'syncing');
      setIsSyncing(true);
      isSyncingRef.current = true;
      try {
          await getAccessToken();
          await ensureSyncStateOwner();

          if (memory.isDeleted) {
              // Delete every Drive file matching the name — duplicates can
              // exist when concurrent uploads race a deletion. See the
              // performMomentSync comment for the full rationale.
              await cleanupFilesByName(`${memory.id}.json`);
              await deleteMemory(memory.id);
              const snapshotJSON = await storage.get(SNAPSHOT_KEY);
              if (snapshotJSON) {
                  const snapshot = JSON.parse(snapshotJSON);
                  delete snapshot[memory.id];
                  await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
              }
              // Clear sync status for deleted notes
              syncStatusMapRef.current.delete(memory.id);
              setSyncStatusVersion(v => v + 1);
          } else {
              await syncFileInternal(memory);
              updateSyncStatus(memory.id, 'synced');
          }
      } catch (e: any) {
          console.error(`[Sync] Single sync failed for ${memory.id}:`, e);
          updateSyncStatus(memory.id, 'error');
          setSyncError('Failed to save changes to Drive.');
          throw e;
      } finally {
          setIsSyncing(false);
          isSyncingRef.current = false;
          void drainPendingSyncs();
      }
  }, [syncFileInternal, getAccessToken, updateSyncStatus, drainPendingSyncs]);

  useEffect(() => {
      performSingleSyncRef.current = performSingleSync;
      performMomentSyncRef.current = performMomentSync;
  }, [performSingleSync, performMomentSync]);

  const retrySyncFile = useCallback(async (memoryId: string) => {
      const memory = await getMemory(memoryId);
      if (!memory) {
          console.error(`[Sync] Retry failed: memory ${memoryId} not found`);
          return;
      }

      updateSyncStatus(memoryId, 'syncing');
      try {
          await getAccessToken();
          await ensureSyncStateOwner();
          await syncFileInternal(memory);
          updateSyncStatus(memoryId, 'synced');
      } catch (e: any) {
          console.error(`[Sync] Retry sync failed for ${memoryId}:`, e);
          updateSyncStatus(memoryId, 'error');
      }
  }, [syncFileInternal, getAccessToken, updateSyncStatus]);

  // Visibility-aware periodic sync:
  // - Foreground: sync every 5 minutes (PERIODIC_SYNC_INTERVAL_MS)
  // - Background: sync every 15 minutes (BACKGROUND_SYNC_INTERVAL_MS) to save battery
  // - On return to foreground: immediate sync if data is stale (>2 min since last sync)
  useEffect(() => {
    if (authStatus !== 'linked') return;

    let intervalId: ReturnType<typeof setInterval>;

    const isStale = async (): Promise<boolean> => {
        const lastStr = await storage.get(LAST_SYNC_KEY);
        if (!lastStr) return true;
        return Date.now() - parseInt(lastStr) > STALE_SYNC_THRESHOLD_MS;
    };

    const trySyncQuietly = async () => {
        try {
            await performSync();
        } catch {
            // Periodic sync errors are non-critical; logged inside performSync
        }
    };

    const startInterval = (ms: number) => {
        if (intervalId) clearInterval(intervalId);
        intervalId = setInterval(trySyncQuietly, ms);
    };

    // Start with the appropriate interval based on current visibility
    const isVisible = document.visibilityState === 'visible';
    startInterval(isVisible ? PERIODIC_SYNC_INTERVAL_MS : BACKGROUND_SYNC_INTERVAL_MS);

    // On visibility change: adjust interval and trigger immediate sync if stale
    const handleVisibilityChange = async () => {
        if (document.visibilityState === 'visible') {
            // Returned to foreground — switch to fast interval
            startInterval(PERIODIC_SYNC_INTERVAL_MS);
            try {
                const stale = await isStale();
                if (stale) trySyncQuietly();
            } catch (err) {
                console.error('[Sync] Error checking for stale sync on visibility change:', err);
            }
        } else {
            // Moved to background — switch to slow interval to save battery
            startInterval(BACKGROUND_SYNC_INTERVAL_MS);
        }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
        clearInterval(intervalId);
        document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [authStatus, performSync]);

  // Drain the Background Sync drive queue from the foreground.
  // The service worker cannot perform Google Drive uploads (needs OAuth),
  // so it notifies us via postMessage to retry here with proper auth.
  useEffect(() => {
    if (authStatus !== 'linked') return;

    const drainDriveSyncQueue = async () => {
        try {
            const pending = await bgSyncPeekAll();
            const driveOps = pending.filter(op => op.type === 'sync-drive');
            if (driveOps.length === 0) return;

            await getAccessToken();
            await ensureSyncStateOwner();
            for (const op of driveOps) {
                try {
                    const { filename, content, existingFileId } = op.payload;
                    if (!filename || !content) {
                        console.warn(`[Sync] BG queue: removing malformed item ${op.id}`);
                        await bgSyncRemove(op.id!);
                        continue;
                    }
                    const uploaded = await uploadFile(filename as string, content, existingFileId as string | undefined);
                    if (uploaded?.modifiedTime) {
                        const noteId = (filename as string).replace('.json', '');
                        const snapshotJSON = await storage.get(SNAPSHOT_KEY);
                        const snapshot = snapshotJSON ? JSON.parse(snapshotJSON) : {};
                        snapshot[noteId] = uploaded.modifiedTime;
                        await storage.set(SNAPSHOT_KEY, JSON.stringify(snapshot));
                    }
                    await bgSyncRemove(op.id!);
                } catch (e) {
                    console.warn(`[Sync] BG queue retry failed for ${op.payload?.noteId}:`, e);
                }
            }
        } catch (e) {
            console.warn('[Sync] Failed to drain drive sync queue:', e);
        }
    };

    const handleSWMessage = (event: MessageEvent) => {
        if (event.data?.type === 'DRIVE_SYNC_PENDING') {
            drainDriveSyncQueue();
        }
    };

    navigator.serviceWorker?.addEventListener('message', handleSWMessage);
    // Also drain on mount in case items were queued while app was closed
    drainDriveSyncQueue();

    return () => {
        navigator.serviceWorker?.removeEventListener('message', handleSWMessage);
    };
  }, [authStatus, getAccessToken]);

  useEffect(() => {
    return () => {
        if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
        // Clean up sync status timers
        for (const timer of syncStatusTimersRef.current.values()) {
            clearTimeout(timer);
        }
    };
  }, []);

  return (
    <SyncContext.Provider value={{
        isSyncing,
        isSyncingDownload,
        syncError,
        sync: performSync,
        syncFile: performSingleSync,
        syncMoment: performMomentSync,
        syncCalendarEvents: performCalendarEventsSync,
        syncTodoItems: performTodoItemsSync,
        retrySyncFile,
        getSyncStatusMap,
        syncStatusVersion,
        pendingCount,
        setOnSyncProgress,
        setOnMemorySynced
    }}>
      {children}
    </SyncContext.Provider>
  );
};

export const useSync = () => {
  const context = useContext(SyncContext);
  if (!context) throw new Error("useSync must be used within SyncProvider");
  return context;
};
