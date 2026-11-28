import type { SQLiteDatabase } from 'expo-sqlite';
import type { SyncedTable } from '../db/migrations';
import type { Change } from './types';

type OutboxRow = {
  seq: number;
  table_name: SyncedTable;
  row_id: string;
  op: 'upsert' | 'delete';
  queued_at: number;
};

/**
 * Pending changes, oldest first, collapsed to one entry per row — a row edited
 * five times offline should cost one push, not five.
 */
export async function pendingChanges(db: SQLiteDatabase, limit = 500): Promise<Change[]> {
  // SQLite resolves the bare `op` column against the row that produced MAX(seq),
  // so each group reports its most recent operation rather than an arbitrary one.
  const rows = await db.getAllAsync<OutboxRow>(
    `SELECT MAX(seq) AS seq, table_name, row_id, op, MAX(queued_at) AS queued_at
       FROM outbox
      GROUP BY table_name, row_id
      ORDER BY seq
      LIMIT ?`,
    [limit],
  );

  const changes: Change[] = [];
  for (const row of rows) {
    /* Read for deletes too: a soft delete is the row with `deleted_at` set, and
       the server has to receive that row to learn it. Only a row that is truly
       gone travels without one. */
    const full = await db.getFirstAsync<Record<string, unknown>>(
      `SELECT * FROM ${row.table_name} WHERE id = ?`,
      [row.row_id],
    );
    changes.push({
      table: row.table_name,
      rowId: row.row_id,
      op: full && full.deleted_at == null ? 'upsert' : 'delete',
      updatedAt: typeof full?.updated_at === 'number' ? full.updated_at : row.queued_at,
      row: full ?? undefined,
      seq: row.seq,
    });
  }
  return changes;
}

/**
 * How far the outbox can be dropped: up to the last change before the first one
 * the server didn't take. The outbox is trimmed by sequence number, so a gap
 * can't be skipped over — it would drop the refused change along with the rest.
 */
export function acknowledgeable(changes: Change[], applied: number[]): number | null {
  const taken = new Set(applied);
  let upTo: number | null = null;
  for (const seq of changes.map((change) => change.seq).filter((seq): seq is number => seq !== undefined).sort((a, b) => a - b)) {
    if (!taken.has(seq)) break;
    upTo = seq;
  }
  return upTo;
}

/** Drops entries the server confirmed. Anything queued since is left alone. */
export async function acknowledge(db: SQLiteDatabase, upToSeq: number): Promise<void> {
  await db.runAsync('DELETE FROM outbox WHERE seq <= ?', [upToSeq]);
}

export async function pendingCount(db: SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM outbox');
  return row?.n ?? 0;
}
