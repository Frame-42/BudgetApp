import type { SQLiteDatabase } from 'expo-sqlite';
import { bookDueRecurring } from './recurring';
import { createRecurring, deleteRecurring } from '../repo/recurring';
import { createTransaction } from '../repo/transactions';
import type { ImportPlan, ImportRow } from '../import/plan';

/**
 * Writes an import. Lives here rather than in `repo/` for the same reason
 * `onboarding.ts` does: repos are typed CRUD for one row at a time, and this is
 * a script that either lands as a batch or not at all.
 *
 * Every row still goes through `createTransaction`, so `insertRow` stamps the
 * sync columns and the v1 triggers feed the outbox — dozens of rows arriving at
 * once is exactly the case where a hand-rolled INSERT would quietly break sync.
 */
export async function commitImport(
  db: SQLiteDatabase,
  plan: ImportPlan,
  accountId: string,
): Promise<number> {
  const rows = plan.rows.filter((row) => !row.skip && row.categoryId !== null);
  if (rows.length === 0) return 0;

  await db.withTransactionAsync(async () => {
    await restoreSchedules(db, rows, accountId);
    for (const row of rows) {
      await createTransaction(db, {
        account_id: accountId,
        category_id: row.categoryId,
        merchant: row.merchant,
        amount_cents: row.amountCents,
        occurred_at: row.occurredAt,
        note: row.note,
        /* A typed row from our own export comes back as typed: its own id, no
           bank id. Carrying the id as `external_id` instead made every
           restored row look imported (see `ImportRow.typed`). */
        ...(row.typed ? { id: row.externalId, external_id: null } : { external_id: row.externalId }),
        split_id: row.splitId,
        split_index: row.splitIndex,
        recurring_id: row.recurring?.id ?? null,
      });
    }
  });

  /* A restored schedule's next date may already have passed while the file sat
     in Files. Booking now, rather than at the next foreground, is what stops a
     restore reading as a month with no rent in it. */
  if (rows.some((row) => row.recurring?.nextDueAt != null)) await bookDueRecurring(db);

  return rows.length;
}

/**
 * Creates every schedule the imported rows belong to that this database has
 * never had, under the file's own id — so the rows' `recurring_id` points at it
 * and re-importing the same file finds it already there.
 *
 * "Never had" counts stopped schedules too: re-importing an old export must not
 * restart a schedule the user has stopped here since.
 *
 * Only schedules with a row actually being written are restored: a schedule
 * whose every occurrence was skipped in review was, as far as the user said,
 * not wanted.
 */
async function restoreSchedules(db: SQLiteDatabase, rows: ImportRow[], accountId: string) {
  /* The latest occurrence names the schedule: an edit to an earlier one acts on
     that occurrence alone, so the newest is the best evidence of its label. */
  const latest = new Map<string, ImportRow>();
  for (const row of rows) {
    if (!row.recurring) continue;
    const held = latest.get(row.recurring.id);
    if (!held || row.occurredAt > held.occurredAt) latest.set(row.recurring.id, row);
  }
  if (latest.size === 0) return;

  const ids = [...latest.keys()];
  const known = await db.getAllAsync<{ id: string }>(
    `SELECT id FROM recurring WHERE id IN (${ids.map(() => '?').join(', ')})`,
    ids,
  );
  const present = new Set(known.map((row) => row.id));

  for (const [id, row] of latest) {
    if (present.has(id) || !row.recurring) continue;
    const schedule = row.recurring;
    await createRecurring(db, {
      id,
      label: row.merchant,
      amount_cents: schedule.amountCents,
      account_id: accountId,
      category_id: row.categoryId,
      cadence: schedule.cadence,
      split_months: schedule.splitMonths,
      anchor_at: schedule.anchorAt,
      // A stopped schedule's next date is never read again; it still needs one.
      next_due_at: schedule.nextDueAt ?? row.occurredAt,
    });
    /* Written then stopped, so its occurrences keep a schedule to belong to —
       the same state "Stop repeating" leaves behind. */
    if (schedule.nextDueAt === null) await deleteRecurring(db, id);
  }
}
