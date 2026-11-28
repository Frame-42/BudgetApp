import type { Change, PullResult, PushResult, SyncEngine } from './types';

/**
 * The default engine: sync is off, so nothing leaves the device. Changes still
 * accumulate in the outbox, so the day sync is turned on it can replay
 * everything that happened before.
 */
export const LocalOnlySyncEngine: SyncEngine = {
  id: 'local-only',
  async pull(): Promise<PullResult> {
    return { changes: [], cursor: '', more: false };
  },
  async push(_changes: Change[]): Promise<PushResult> {
    return { applied: [] };
  },
};
