import { ICloudSync, type CloudDeletion, type CloudRecord } from '../../modules/icloud-sync';
import { SYNCED_TABLES, type SyncedTable } from '../db/migrations';
import type { Change, SyncEngine } from './types';

/** CloudKit takes at most 400 records per modify; leave headroom for deletions. */
const BATCH = 300;

const isSynced = (table: string): table is SyncedTable => (SYNCED_TABLES as readonly string[]).includes(table);

/** A CloudKit failure, carrying the bridge's code so `sync/run.ts` can act on it. */
export class CloudError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const asCloudError = (problem: unknown): CloudError => {
  if (problem instanceof CloudError) return problem;
  const { message, code } = (problem ?? {}) as { message?: string; code?: string };
  return new CloudError(message ?? 'iCloud could not be reached.', code ?? 'other');
};

/**
 * The CloudKit engine. Each synced row is one record — type is the table, name
 * is the row id, `payload` is the row as JSON — so adding a column needs no
 * CloudKit schema change, and nothing here knows what a budget is.
 */
export function cloudKitEngine(native = ICloudSync): SyncEngine {
  if (!native) throw new CloudError('iCloud sync needs the dev build.', 'unavailable');

  return {
    id: 'cloudkit',

    async pull(cursor) {
      const page = await native.fetchChanges(cursor).catch((problem) => {
        throw asCloudError(problem);
      });
      const changes: Change[] = [];
      for (const record of page.records) {
        if (!isSynced(record.type)) continue;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(record.payload);
        } catch {
          continue; // a record nobody can read is not worth stopping the pull for
        }
        changes.push({
          table: record.type,
          rowId: record.id,
          op: row.deleted_at == null ? 'upsert' : 'delete',
          updatedAt: record.updatedAt,
          row,
        });
      }
      for (const gone of page.deletions) {
        if (isSynced(gone.type)) {
          changes.push({ table: gone.type, rowId: gone.id, op: 'delete', updatedAt: 0 });
        }
      }
      return { changes, cursor: page.token, more: page.moreComing };
    },

    async push(changes) {
      const applied: number[] = [];
      for (let i = 0; i < changes.length; i += BATCH) {
        const batch = changes.slice(i, i + BATCH);
        const records: CloudRecord[] = [];
        const deletions: CloudDeletion[] = [];
        for (const change of batch) {
          if (change.row) {
            records.push({
              type: change.table,
              id: change.rowId,
              payload: JSON.stringify(change.row),
              updatedAt: change.updatedAt,
            });
          } else {
            deletions.push({ type: change.table, id: change.rowId });
          }
        }
        const { failed } = await native.save(records, deletions).catch((problem) => {
          throw asCloudError(problem);
        });
        const refused = new Set(failed.map((failure) => failure.id));
        for (const change of batch) {
          if (change.seq !== undefined && !refused.has(change.rowId)) applied.push(change.seq);
        }
        if (failed.length > 0) {
          // Stop at the first refusal: the outbox is acknowledged in order, so
          // anything pushed after it couldn't be dropped yet anyway.
          return { applied, refused: { code: failed[0].code, message: failed[0].message } };
        }
      }
      return { applied };
    },
  };
}
