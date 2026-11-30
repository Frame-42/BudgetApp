/**
 * A CSV writer, in the shape `src/import/csv.ts` reads.
 *
 * The mirror of the importer on purpose: an export this app cannot read back is
 * not a backup, it is a report. Every column here is a column `import/plan.ts`
 * looks at, so a file that leaves round-trips into the same transactions.
 */
import type { Cadence } from '../db/types';
import { isoLocal } from '../time';

/** RFC4180's line ending. `splitRows` accepts either, but this is the standard. */
const EOL = '\r\n';

/** Quoting is only required around these; leaving it off keeps the file legible. */
const NEEDS_QUOTES = /["\r\n,]/;

const field = (value: string): string =>
  NEEDS_QUOTES.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

/** Header plus rows, quoted where it matters, with a trailing newline. */
export const toCsv = (columns: string[], rows: string[][]): string =>
  [columns, ...rows].map((row) => row.map(field).join(',')).join(EOL) + EOL;

/**
 * The columns, in the order a person scanning the file would want them: when,
 * how much, who, and the bookkeeping afterwards.
 *
 * `transaction_id` is last but it is not optional — the importer requires it and
 * uses it to recognise a row it has already seen, which is what makes importing
 * this file twice safe.
 */
export const EXPORT_COLUMNS = [
  'datetime',
  'amount',
  'name',
  'category',
  'note',
  'transaction_id',
  'entered',
  /*
   * The grouping the rows above lose on their own. Every part of a split and
   * every occurrence of a schedule is still its own row — the money is right
   * without these — but without them a restore is N unrelated transactions
   * and a schedule that has stopped booking. `import/plan.ts` reads all of
   * them back; a bank's file simply doesn't have them.
   */
  'split_id',
  'split_index',
  'repeat_id',
  'repeat',
  'repeat_from',
  'repeat_next',
  'repeat_amount',
  'repeat_months',
];

export type ExportRow = {
  occurredAt: number;
  /** Signed, as stored: negative is money out. */
  amountCents: number;
  merchant: string;
  category: string | null;
  note: string | null;
  /**
   * The bank's own id where there was one, and this app's row id where there
   * wasn't — so every row carries a stable, unique id rather than the importer's
   * required column being blank for everything typed by hand.
   */
  transactionId: string;
  /**
   * Typed into the app rather than imported from a bank. Written as `entered`
   * (`typed` or `imported`) because `transaction_id` alone can't say which: a
   * hand-typed row carries the app's own id there. Without it a restore files
   * every row as a bank import, so the importer's duplicate check, which only
   * looks at typed rows, and its "last import" date both stop working.
   */
  typed: boolean;
  /** Set only on a part of a group of two or more; a group of one is no split. */
  split: { id: string; index: number } | null;
  /** The schedule this row is an occurrence of, stopped or not. */
  repeat: ExportSchedule | null;
};

/**
 * Written onto every occurrence rather than once per schedule, because the file
 * has no other place to put it — and repeating it means any one row that makes
 * it back in is enough to restore the schedule.
 */
export type ExportSchedule = {
  id: string;
  cadence: Cadence;
  /** The first occurrence, which every later one is measured from. */
  anchorAt: number;
  /** Null once stopped: a blank `repeat_next` is how the file says so. */
  nextDueAt: number | null;
  /** Signed: the whole occurrence, before spreading. */
  amountCents: number;
  splitMonths: number;
};

/** Decimal euros, signed, because that is what the importer parses. */
const euros = (cents: number): string => (cents / 100).toFixed(2);

export function transactionsToCsv(rows: ExportRow[]): string {
  return toCsv(
    EXPORT_COLUMNS,
    rows.map((row) => [
      isoLocal(row.occurredAt),
      // Cents are the storage format, not the interchange one.
      euros(row.amountCents),
      row.merchant,
      row.category ?? '',
      row.note ?? '',
      row.transactionId,
      row.typed ? 'typed' : 'imported',
      row.split?.id ?? '',
      row.split ? String(row.split.index) : '',
      row.repeat?.id ?? '',
      row.repeat?.cadence ?? '',
      row.repeat ? isoLocal(row.repeat.anchorAt) : '',
      row.repeat?.nextDueAt != null ? isoLocal(row.repeat.nextDueAt) : '',
      row.repeat ? euros(row.repeat.amountCents) : '',
      row.repeat ? String(row.repeat.splitMonths) : '',
    ]),
  );
}

/** `budget-2026-09-06.csv` — dated, so two exports don't collide in Files. */
export const exportFilename = (at: number = Date.now()): string =>
  `budget-${isoLocal(at).slice(0, 10)}.csv`;
