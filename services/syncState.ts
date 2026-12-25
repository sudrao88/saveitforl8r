import { storage } from './platform';

// Drive sync bookkeeping. The snapshot maps each synced item to the Drive
// modifiedTime we last saw; "in the snapshot but gone from Drive" is how the
// delta sync recognises a delete made on another device.
export const SNAPSHOT_KEY = 'gdrive_remote_snapshot';
export const LAST_SYNC_KEY = 'gdrive_last_sync_time';
// The Google account (`sub`) the snapshot was built against.
export const SNAPSHOT_OWNER_KEY = 'gdrive_snapshot_owner';
const USER_ID_KEY = 'gdrive_user_id';

/** Forget what we know about the remote. The next sync treats Drive as unseen. */
export const resetSyncState = async (): Promise<void> => {
  await storage.remove(SNAPSHOT_KEY);
  await storage.remove(LAST_SYNC_KEY);
};

/**
 * Make sure the snapshot belongs to the account that is linked now. A snapshot
 * built against another account lists files this account never had, and the
 * delta sync would read every one of them as "deleted on another device" and
 * delete the local copy. Call after the access token is known to be valid (a
 * refresh can be what records the account id).
 *
 * Returns true when the snapshot was discarded.
 */
export const ensureSyncStateOwner = async (): Promise<boolean> => {
  const userId = await storage.get(USER_ID_KEY);
  const owner = await storage.get(SNAPSHOT_OWNER_KEY);

  if (!owner) {
    // Snapshots from before ownership was tracked: adopt the current account.
    if (userId) await storage.set(SNAPSHOT_OWNER_KEY, userId);
    return false;
  }
  if (userId === owner) return false;

  // Different account, or the account can't be identified: don't trust it.
  console.warn('[Sync] Snapshot belongs to a different account; discarding it');
  await resetSyncState();
  if (userId) {
    await storage.set(SNAPSHOT_OWNER_KEY, userId);
  } else {
    await storage.remove(SNAPSHOT_OWNER_KEY);
  }
  return true;
};
