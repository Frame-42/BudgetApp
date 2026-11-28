import type { SyncedTable } from '../db/migrations';

/**
 * One row's worth of change, in both directions. Deliberately dumb: a table
 * name, the row, and when it changed — anything a server can express.
 */
export type Change = {
  table: SyncedTable;
  rowId: string;
  /**
   * `delete` with a `row` is a soft delete — the row travels with its
   * `deleted_at` set, like any other edit. `delete` without one means the row is
   * gone outright, which only a lost natural-key conflict does (`sync/apply.ts`).
   */
  op: 'upsert' | 'delete';
  updatedAt: number;
  /** The full row, whenever there still is one. */
  row?: Record<string, unknown>;
  /** The outbox entry this came from; absent on a change pulled from the server. */
  seq?: number;
};

export type PullResult = {
  changes: Change[];
  /** Opaque: where the next pull carries on from. CloudKit calls it a change token. */
  cursor: string;
  /** True when the server has another page waiting. */
  more: boolean;
};

export type PushResult = {
  /** Outbox sequence numbers the server accepted, safe to drop locally. */
  applied: number[];
  /** Set when the server turned a row down; what came before it still applied. */
  refused?: { code: string; message: string };
};

/**
 * The whole surface a backend has to implement. CloudKit (`sync/cloudkit.ts`)
 * is the one there is; Supabase or a bespoke API could satisfy it too, and the
 * repositories and screens never learn which one is in use.
 *
 * Conflict rule: last write wins on `updated_at`, resolved on the device in
 * `sync/apply.ts` rather than by the server, so the server can be dumb storage.
 * Deletes are soft (`deleted_at`), so a deletion is a fact that propagates
 * rather than an absence that can't.
 */
export interface SyncEngine {
  readonly id: string;
  /** `null` asks for everything the server holds. */
  pull(cursor: string | null): Promise<PullResult>;
  push(changes: Change[]): Promise<PushResult>;
}
