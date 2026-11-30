import type { SQLiteDatabase } from 'expo-sqlite';
import { SYNCED_TABLES, type SyncedTable } from '../db/migrations';
import type { Change } from './types';

/**
 * Writes changes pulled from the server into the local database.
 *
 * The server is dumb storage; every conflict is settled here, the same way on
 * every device, so they all converge without the server taking a side:
 *
 * - **Same id:** last write wins on `updated_at`. A tie (two devices in the same
 *   millisecond) goes to the row that serialises larger — arbitrary, but the
 *   same answer everywhere, which is all a tie-break has to be.
 * - **Same natural key, different id:** two devices each minted a row for one
 *   fact — a budget for the same month and category, the same setting, the same
 *   occurrence of a schedule booked offline on both. Exactly one survives; the
 *   loser is removed here *and* returned, so the caller deletes it from the
 *   server and the other devices drop it on their next pull.
 *
 * Expects to run inside the caller's transaction. That is an ordinary one on the
 * main connection rather than an exclusive one: the change listener only hears
 * the connection it was opened on, and the screens have to learn about a pull.
 * So a local write can interleave, which is why the outbox is trimmed only for
 * the rows this wrote, not wholesale.
 */

/** Parents before children, for readability; foreign keys are deferred anyway. */
const ORDER: readonly SyncedTable[] = ['accounts', 'categories', 'recurring', 'transactions', 'budgets', 'settings'];

type Row = Record<string, unknown>;

/** Key order fixed, so two devices serialise the same row to the same string. */
export function stableJson(row: Row): string {
  return JSON.stringify(Object.fromEntries(Object.keys(row).sort().map((key) => [key, row[key]])));
}

const stamp = (row: Row): number => (typeof row.updated_at === 'number' ? row.updated_at : 0);

/** Whether `incoming` should replace `held` under last-write-wins. */
export function newer(incoming: Row, held: Row): boolean {
  const a = stamp(incoming);
  const b = stamp(held);
  return a !== b ? a > b : stableJson(incoming) > stableJson(held);
}

type NaturalKey = {
  /** Finds rows other than `id` that hold the same fact. */
  sql: string;
  params: (row: Row) => unknown[];
  /** Whether `row` takes part at all; a dead occurrence is no rival. */
  applies?: (row: Row) => boolean;
  /** True when `incoming` should survive over `rival`. */
  beats: (incoming: Row, rival: Row) => boolean;
};

/**
 * The facts that have a key of their own besides the id. Budgets and settings
 * are UNIQUE in the schema (soft-deleted rows included), so an insert of the
 * loser would fail outright; occurrences aren't, but a booking made on both
 * devices is the same rent paid once.
 */
const NATURAL_KEYS: Partial<Record<SyncedTable, NaturalKey>> = {
  budgets: {
    sql: `SELECT * FROM budgets WHERE month = ? AND IFNULL(category_id, '') = ? AND id <> ?`,
    params: (row) => [row.month, row.category_id ?? '', row.id],
    beats: newer,
  },
  settings: {
    sql: 'SELECT * FROM settings WHERE key = ? AND id <> ?',
    params: (row) => [row.key, row.id],
    beats: newer,
  },
  transactions: {
    sql: `SELECT * FROM transactions
           WHERE recurring_id = ? AND occurred_at = ? AND IFNULL(split_index, 0) = ?
             AND deleted_at IS NULL AND id <> ?`,
    params: (row) => [row.recurring_id, row.occurred_at, row.split_index ?? 0, row.id],
    applies: (row) => row.recurring_id != null && row.deleted_at == null,
    /* Neither booking is "later" in any meaningful sense, so the smaller group
       wins. Compared by split id where there is one, so every part of one
       booking wins or loses together and no group comes out half from each. */
    beats: (incoming, rival) => String(incoming.split_id ?? incoming.id) < String(rival.split_id ?? rival.id),
  },
};

const columnCache = new Map<SyncedTable, Set<string>>();

/** The table's columns here. A row from a newer build may carry more; those are dropped. */
async function columnsOf(db: SQLiteDatabase, table: SyncedTable): Promise<Set<string>> {
  let held = columnCache.get(table);
  if (!held) {
    const info = await db.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
    held = new Set(info.map((column) => column.name));
    columnCache.set(table, held);
  }
  return held;
}

const isSynced = (table: string): table is SyncedTable => (SYNCED_TABLES as readonly string[]).includes(table);

export type Removal = { table: SyncedTable; rowId: string };

export async function applyRemote(db: SQLiteDatabase, changes: Change[]): Promise<Removal[]> {
  const removals: Removal[] = [];
  if (changes.length === 0) return removals;

  const mark = await db.getFirstAsync<{ seq: number | null }>('SELECT MAX(seq) AS seq FROM outbox');
  // A pulled batch can name a category before the category itself arrives.
  await db.execAsync('PRAGMA defer_foreign_keys = ON');

  const sorted = changes
    .filter((change) => isSynced(change.table))
    .sort((a, b) => ORDER.indexOf(a.table) - ORDER.indexOf(b.table));

  const touched: Removal[] = [];
  for (const change of sorted) {
    if (!change.row) {
      await db.runAsync(`DELETE FROM ${change.table} WHERE id = ?`, [change.rowId]);
      touched.push({ table: change.table, rowId: change.rowId });
      continue;
    }

    const columns = await columnsOf(db, change.table);
    const incoming: Row = Object.fromEntries(
      Object.entries(change.row).filter(([key]) => columns.has(key)),
    );
    incoming.id = change.rowId;

    const held = await db.getFirstAsync<Row>(`SELECT * FROM ${change.table} WHERE id = ?`, [change.rowId]);
    if (held && !newer(incoming, held)) continue;

    const key = NATURAL_KEYS[change.table];
    if (key && (key.applies?.(incoming) ?? true)) {
      const rivals = await db.getAllAsync<Row>(key.sql, key.params(incoming) as never[]);
      const live = rivals.filter((rival) => key.applies?.(rival) ?? true);
      if (live.some((rival) => !key.beats(incoming, rival))) {
        removals.push({ table: change.table, rowId: change.rowId });
        continue;
      }
      for (const rival of live) {
        await db.runAsync(`DELETE FROM ${change.table} WHERE id = ?`, [rival.id as string]);
        removals.push({ table: change.table, rowId: rival.id as string });
        touched.push({ table: change.table, rowId: rival.id as string });
      }
    }

    const names = Object.keys(incoming);
    const updates = names.filter((name) => name !== 'id').map((name) => `${name} = excluded.${name}`);
    await db.runAsync(
      `INSERT INTO ${change.table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})
       ON CONFLICT(id) DO UPDATE SET ${updates.join(', ')}`,
      names.map((name) => incoming[name]) as never[],
    );
    touched.push({ table: change.table, rowId: change.rowId });
  }

  /* The triggers queued every write above as if it were local; it isn't, and
     pushing it back would echo each pull to the server forever. */
  for (const { table, rowId } of touched) {
    await db.runAsync('DELETE FROM outbox WHERE seq > ? AND table_name = ? AND row_id = ?', [
      mark?.seq ?? 0,
      table,
      rowId,
    ]);
  }
  return removals;
}
