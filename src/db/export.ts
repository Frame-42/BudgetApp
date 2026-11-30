import type { SQLiteDatabase } from 'expo-sqlite';
import { transactionsToCsv, type ExportRow } from '../export/csv';
import type { Cadence } from './types';

/**
 * Reads an export. The mirror of `db/import.ts`, and here for the same reason:
 * repos are typed CRUD for one row at a time, and this is one query over the
 * whole table.
 *
 * Joined to categories the way `queries/trends.ts` does — LEFT, and without the
 * `archived` filter — so a category switched off later still names the money
 * that went through it, and a transaction with no category still exports.
 */
export async function loadExportRows(db: SQLiteDatabase): Promise<ExportRow[]> {
  const rows = await db.getAllAsync<{
    id: string;
    external_id: string | null;
    merchant: string;
    amount_cents: number;
    occurred_at: number;
    note: string | null;
    category: string | null;
    split_id: string | null;
    split_index: number | null;
    repeat_id: string | null;
    cadence: Cadence | null;
    anchor_at: number | null;
    next_due_at: number | null;
    repeat_amount: number | null;
    split_months: number | null;
    repeat_deleted: number | null;
  }>(
    /*
     * The split count is taken over live parts, so a group that has shrunk to
     * one row exports as no split at all — the same rule `queries/transactions.ts`
     * reads it by. The schedule is joined without a `deleted_at` filter: a
     * stopped one still owns its occurrences, and the file says it stopped.
     */
    `SELECT t.id, t.external_id, t.merchant, t.amount_cents, t.occurred_at, t.note,
            c.name AS category,
            CASE WHEN g.n > 1 THEN t.split_id END AS split_id, t.split_index,
            r.id AS repeat_id, r.cadence, r.anchor_at, r.next_due_at,
            r.amount_cents AS repeat_amount, r.split_months, r.deleted_at AS repeat_deleted
       FROM transactions t
       LEFT JOIN categories c ON c.id = t.category_id
       LEFT JOIN (SELECT split_id, COUNT(*) AS n FROM transactions
                   WHERE deleted_at IS NULL AND split_id IS NOT NULL
                   GROUP BY split_id) g ON g.split_id = t.split_id
       LEFT JOIN recurring r ON r.id = t.recurring_id
      WHERE t.deleted_at IS NULL
      ORDER BY t.occurred_at ASC, t.id ASC`,
  );

  return rows.map((row) => ({
    occurredAt: row.occurred_at,
    amountCents: row.amount_cents,
    merchant: row.merchant,
    category: row.category,
    note: row.note,
    transactionId: row.external_id ?? row.id,
    typed: row.external_id === null,
    split: row.split_id ? { id: row.split_id, index: row.split_index ?? 0 } : null,
    repeat:
      row.repeat_id && row.cadence && row.next_due_at !== null
        ? {
            id: row.repeat_id,
            cadence: row.cadence,
            // Pre-v4 rows have no anchor; `bookDueRecurring` treats the next due
            // date as one, so the file does too.
            anchorAt: row.anchor_at ?? row.next_due_at,
            nextDueAt: row.repeat_deleted === null ? row.next_due_at : null,
            amountCents: row.repeat_amount ?? row.amount_cents,
            splitMonths: row.split_months ?? 1,
          }
        : null,
  }));
}

/** Everything the app has recorded, as one CSV. Oldest first, like a statement. */
export async function exportTransactionsCsv(
  db: SQLiteDatabase,
): Promise<{ text: string; count: number }> {
  const rows = await loadExportRows(db);
  return { text: transactionsToCsv(rows), count: rows.length };
}
