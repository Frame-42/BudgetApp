import { requireOptionalNativeModule } from 'expo';

export type AccountStatus = 'available' | 'noAccount' | 'restricted' | 'temporarilyUnavailable' | 'unknown';

/** A row as CloudKit holds it: opaque JSON, filed under its table and id. */
export type CloudRecord = { type: string; id: string; payload: string; updatedAt: number };
export type CloudDeletion = { type: string; id: string };

export type ChangePage = {
  records: CloudRecord[];
  deletions: CloudDeletion[];
  token: string;
  moreComing: boolean;
};

/**
 * The error `code` a rejected call carries: `tokenExpired`, `zoneGone`,
 * `noAccount`, `offline`, `quotaExceeded` or `other`.
 */
export type CloudErrorCode = 'tokenExpired' | 'zoneGone' | 'noAccount' | 'offline' | 'quotaExceeded' | 'other';

type ICloudSyncNative = {
  accountStatus(): Promise<AccountStatus>;
  ensureZone(): Promise<void>;
  fetchChanges(token: string | null): Promise<ChangePage>;
  save(
    records: CloudRecord[],
    deletions: CloudDeletion[],
  ): Promise<{ failed: { id: string; code: CloudErrorCode; message: string }[] }>;
};

/**
 * Null in Expo Go and on Android, which carry no such module — the app then
 * simply has no iCloud row, and stays the no-build loop it was.
 */
export const ICloudSync = requireOptionalNativeModule<ICloudSyncNative>('ICloudSync');
