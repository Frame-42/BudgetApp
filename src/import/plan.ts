/**
 * Turns an export into a set of decisions, without writing anything.
 *
 * Kept separate from `db/import.ts` so that what the preview shows and what the
 * commit writes are the same object: nothing is re-derived between the screen
 * and the insert.
 */
import type { SQLiteDatabase } from 'expo-sqlite';
import type { Cadence } from '../db/types';
import { clampMonths } from '../db/split';
import { listCategories } from '../repo/categories';
import { CsvError, parseCsv } from './csv';
import { categoryForMcc, isSavebackInvestment, isSecuritiesPurchase, merchantKey, merchantName } from './rules';

/** Columns without which this is not a transaction export at all. */
const REQUIRED = ['datetime', 'amount', 'name', 'transaction_id'];

/**
 * Whether text (e.g. clipboard contents) is worth offering as an import —
 * same header check `buildPlan` itself enforces, so this can't say yes to
 * something the actual parse would then reject.
 */
export function looksLikeImportableCsv(text: string): boolean {
  if (!text.trim()) return false;
  try {
    return parseCsv(text, REQUIRED).length > 0;
  } catch {
    return false;
  }
}

/** How far apart two rows can sit and still be the same purchase typed twice. */
const FUZZY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

export type ImportRow = {
  /** The file's `transaction_id`: the row's identity within this plan. */
  externalId: string;
  /**
   * A row our own export marked `typed`. It is restored as a hand-typed row
   * under `externalId` as its own id, with no `external_id`, so the duplicate
   * check and the last-import date keep treating it as typed.
   */
  typed: boolean;
  merchant: string;
  key: string;
  amountCents: number;
  occurredAt: number;
  note: string | null;
  categoryId: string | null;
  /** Why it was categorised, for the preview to explain itself. */
  via: 'trading' | 'memory' | 'named' | 'mcc' | null;
  /** An existing transaction this looks like; the user decides. */
  duplicateOf: { merchant: string; occurredAt: number } | null;
  /** Excluded from the write: no category, or the user said not to. */
  skip: boolean;
  /**
   * Whether the user has ruled on this row. Separate from `skip` because a
   * flagged duplicate *starts* skipped — inferring "decided" from it would keep
   * asking about a row the user already dismissed.
   */
  decided: boolean;
  /**
   * The group this row was a part of in our own export. Kept as the file's id
   * rather than a fresh one, so a later export that grew the group lands its
   * new parts in the same one. Null for a bank's file, which has no such thing.
   */
  splitId: string | null;
  splitIndex: number | null;
  /** The schedule this row was an occurrence of, as our own export described it. */
  recurring: ImportSchedule | null;
};

/** A schedule as the file describes it; `commitImport` creates it if it is new. */
export type ImportSchedule = {
  id: string;
  cadence: Cadence;
  anchorAt: number;
  /** Null when the schedule had been stopped. */
  nextDueAt: number | null;
  amountCents: number;
  splitMonths: number;
};

const CADENCES: readonly string[] = ['week', 'month', 'year'] satisfies Cadence[];

/**
 * The split columns, or null when they are absent or unreadable. A broken pair
 * only costs the grouping: the row itself still imports as an ordinary one.
 */
function readSplit(record: Record<string, string>): { splitId: string | null; splitIndex: number | null } {
  const id = record.split_id ?? '';
  const index = Number(record.split_index);
  return id !== '' && record.split_index !== '' && Number.isInteger(index) && index >= 0
    ? { splitId: id, splitIndex: index }
    : { splitId: null, splitIndex: null };
}

/** The schedule columns, or null unless every one a schedule needs is readable. */
function readSchedule(record: Record<string, string>): ImportSchedule | null {
  const id = record.repeat_id ?? '';
  const cadence = record.repeat ?? '';
  const anchorAt = Date.parse(record.repeat_from ?? '');
  const amountCents = Math.round(Number.parseFloat(record.repeat_amount ?? '') * 100);
  if (id === '' || !CADENCES.includes(cadence) || !Number.isFinite(anchorAt)) return null;
  if (!Number.isFinite(amountCents) || amountCents === 0) return null;

  // Blank is the file's word for "stopped"; anything else has to be a date, or
  // a schedule that was running would come back as one that never books again.
  const next = record.repeat_next ?? '';
  const nextDueAt = next === '' ? null : Date.parse(next);
  if (nextDueAt !== null && !Number.isFinite(nextDueAt)) return null;

  const months = Number.parseInt(record.repeat_months ?? '', 10);
  return {
    id,
    cadence: cadence as Cadence,
    anchorAt,
    nextDueAt,
    amountCents,
    splitMonths: Number.isFinite(months) ? clampMonths(months) : 1,
  };
}

export type ImportPlan = {
  rows: ImportRow[];
  /** Positive amounts. The user's rule: money coming in is not imported. */
  ignoredIncoming: number;
  /** Already in the database under the same bank id. */
  alreadyPresent: number;
  /** SAVEBACK investment contributions, which are not spending. */
  ignoredSaveback: number;
  /**
   * How far this file's previous import reached: the latest date among the
   * file's own rows that are already in the database by id. Null when the file
   * overlaps nothing.
   *
   * Read off the overlap rather than off the database's latest imported row.
   * That one counts every row with an `external_id`, and restoring our own
   * export gives every row one, hand-typed rows and future split parts
   * included. After a restore it sat past the whole bank file, so the
   * choice never appeared, and "just what's new" would have skipped real
   * bank rows had it appeared. A row that never came from this bank can't be
   * in this file's overlap.
   */
  latestImportedAt: number | null;
};

/** Rows still needing a person: no category, or a possible duplicate. */
export const needsReview = (plan: ImportPlan): ImportRow[] =>
  plan.rows.filter((row) => !row.decided && (row.categoryId === null || row.duplicateOf !== null));

export const readyCount = (plan: ImportPlan): number =>
  plan.rows.filter((row) => !row.skip && row.categoryId !== null && row.duplicateOf === null).length;

/**
 * How many rows in the plan land at or before the last import — what
 * "just what's new" would drop. Rows are compared, not the file's raw dates,
 * so an ignored or already-present row (never in `plan.rows` at all) doesn't
 * count as overlap on its own.
 */
export function rowsBeforeLastImport(plan: ImportPlan): number {
  const cutoff = plan.latestImportedAt;
  return cutoff === null ? 0 : plan.rows.filter((row) => row.occurredAt <= cutoff).length;
}

/**
 * Whether the file reaches both back to before the last import and forward
 * past it — the only shape where "everything" and "just what's new" would
 * actually produce different imports. A file that is entirely new, or
 * entirely inside what was already imported, has nothing to choose between.
 */
export function offersImportCutoff(plan: ImportPlan): boolean {
  const before = rowsBeforeLastImport(plan);
  return before > 0 && before < plan.rows.length;
}

/**
 * "Just what's new": every row at or before the last import is marked
 * skipped and decided, so it never reaches review or the commit — the same
 * two fields a reviewed row is left in, which is what keeps `commitImport`,
 * `readyCount` and `needsReview` from needing to know this choice exists.
 *
 * This is a date cutoff, not a completeness check: a transaction the bank
 * only added retroactively, or that a past export missed, is dropped along
 * with everything else before the line. That trade — reviewing only what's
 * new, at the cost of a rare backfilled row — is the whole point of offering
 * the choice rather than always doing this.
 */
export function keepSinceLastImport(plan: ImportPlan): ImportPlan {
  const cutoff = plan.latestImportedAt;
  if (cutoff === null) return plan;
  return {
    ...plan,
    rows: plan.rows.map((row) => (row.occurredAt <= cutoff ? { ...row, skip: true, decided: true } : row)),
  };
}

/**
 * The review queue as *questions* rather than rows.
 *
 * A month of card spending holds the same shop over and over, and "which
 * category is Amazon?" is one decision however many rows carry it. Uncategorised
 * rows are therefore grouped by merchant key and answered once — the answer
 * lands on every row in the group, and the memory picks the merchant up for good
 * on the next import.
 *
 * A flagged duplicate is the exception and stays one question per row: that one
 * asks "is this the same purchase I already typed in?", which is about the
 * individual row, and two runs to the same shop on one afternoon have to be
 * answerable differently.
 */
export function reviewGroups(plan: ImportPlan): ImportRow[][] {
  const groups: ImportRow[][] = [];
  const byKey = new Map<string, ImportRow[]>();

  for (const row of needsReview(plan)) {
    // An empty key means nothing in the descriptor was matchable. Grouping on it
    // would file unrelated nameless rows together under a single answer.
    if (row.duplicateOf !== null || row.key === '') {
      groups.push([row]);
      continue;
    }

    const held = byKey.get(row.key);
    if (held) {
      // Held by reference, so a later row joins a group already in place and the
      // queue keeps the order the merchants first appear in the file.
      held.push(row);
      continue;
    }
    const group = [row];
    byKey.set(row.key, group);
    groups.push(group);
  }

  return groups;
}

/**
 * What the user's own history says a merchant belongs to. Built by counting,
 * so the answer is whatever they have picked most often for that merchant.
 *
 * This intentionally outranks the MCC table: a code is a guess about a business,
 * while this is a decision the user already made.
 */
async function merchantMemory(db: SQLiteDatabase): Promise<Map<string, string>> {
  const rows = await db.getAllAsync<{ merchant: string; category_id: string; n: number }>(
    `SELECT merchant, category_id, COUNT(*) AS n FROM transactions
      WHERE deleted_at IS NULL AND category_id IS NOT NULL
      GROUP BY merchant, category_id`,
  );

  const best = new Map<string, { categoryId: string; n: number }>();
  for (const row of rows) {
    const key = merchantKey(row.merchant);
    if (key === '') continue;
    const held = best.get(key);
    if (!held || row.n > held.n) best.set(key, { categoryId: row.category_id, n: row.n });
  }
  return new Map([...best].map(([key, held]) => [key, held.categoryId]));
}

/** How late a savings-plan BUY can land after the reward it invests and still count as the same event. */
const SAVEBACK_INVEST_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Finds the not-yet-used reward this BUY looks like it invests — same fund,
 * same amount to the cent, closest in time — and marks it used so a second
 * BUY at the same amount can't claim it too.
 *
 * Deliberately narrow, because a false match drops real spending: the fund has
 * to be named (two blank symbols are not the same fund), and the BUY has to
 * come after the reward — an order placed before it cannot be investing it.
 */
function consumeSavebackReward(
  rewards: { symbol: string; amountCents: number; occurredAt: number; used: boolean }[],
  symbol: string,
  amountCents: number,
  occurredAt: number,
): boolean {
  if (symbol === '') return false;
  let best: (typeof rewards)[number] | null = null;
  for (const reward of rewards) {
    if (reward.used || reward.symbol !== symbol || reward.amountCents !== amountCents) continue;
    const delta = occurredAt - reward.occurredAt;
    // Written as the test that has to pass, so an unparseable date (NaN) fails it.
    if (!(delta >= 0 && delta <= SAVEBACK_INVEST_WINDOW_MS)) continue;
    if (!best || delta < occurredAt - best.occurredAt) best = reward;
  }
  if (!best) return false;
  best.used = true;
  return true;
}

export async function buildImportPlan(db: SQLiteDatabase, text: string): Promise<ImportPlan> {
  const records = parseCsv(text, REQUIRED);
  if (records.length === 0) throw new CsvError('That file has no transactions in it.');

  const [categories, memory, existing, everything] = await Promise.all([
    listCategories(db),
    merchantMemory(db),
    db.getAllAsync<{
      external_id: string | null;
      merchant: string;
      amount_cents: number;
      occurred_at: number;
      id?: string;
      deleted_at?: number | null;
    }>(
      // Deleted rows too, only for their ids (below).
      'SELECT external_id, merchant, amount_cents, occurred_at, id, deleted_at FROM transactions',
    ),
  ]).then(([categories, memory, all]) => [categories, memory, all.filter((row) => row.deleted_at == null), all] as const);

  /* Every row id, deleted ones included: a typed row from our own export whose
     id is here was restored already, or was restored and then deleted, which
     a re-import must not undo. Either way it is skipped, and that is what
     makes restoring the same file twice harmless. */
  const rowIds = new Set(everything.map((row) => row.id).filter(Boolean) as string[]);

  const byName = new Map(categories.map((category) => [category.name, category.id]));
  // 'Misc' was called 'Other' until migration v6, and a backup exported before
  // then still says so. Without this its catch-all rows would restore into review.
  const misc = byName.get('Misc');
  if (misc && !byName.has('Other')) byName.set('Other', misc);
  const imported = new Set(existing.map((row) => row.external_id).filter(Boolean) as string[]);
  const handEntered = existing.filter((row) => row.external_id === null);

  const rows: ImportRow[] = [];
  const seen = new Set<string>();
  let ignoredIncoming = 0;
  let alreadyPresent = 0;
  let ignoredSaveback = 0;
  let latestImportedAt: number | null = null;

  // A SAVEBACK reward doesn't stay cash: a savings-plan BUY of the same fund,
  // for the same amount, follows within a few days to actually invest it. That
  // BUY is the reward becoming shares, not the user spending money, so it has
  // to be excluded alongside the reward itself or the same euro shows up as
  // both a saveback and a purchase.
  const savebackRewards = records
    .filter((record) => isSavebackInvestment(record.type ?? ''))
    .map((record) => ({
      symbol: (record.symbol ?? '').trim(),
      amountCents: Math.abs(Math.round(Number.parseFloat(record.amount || '0') * 100)),
      occurredAt: Number.isFinite(Date.parse(record.datetime))
        ? Date.parse(record.datetime)
        : Date.parse(record.date),
      used: false,
    }));

  for (const record of records) {
    if (isSavebackInvestment(record.type ?? '')) {
      ignoredSaveback++;
      continue;
    }

    const amountCents = Math.round(Number.parseFloat(record.amount || '0') * 100);
    const occurredAt = Number.isFinite(Date.parse(record.datetime))
      ? Date.parse(record.datetime)
      : Date.parse(record.date);

    // Money out only: a sale of the same fund carries category TRADING too, and
    // must not use up the reward the real order is about to claim.
    if (
      amountCents < 0 &&
      isSecuritiesPurchase({ type: record.type ?? '', category: record.category ?? '' }) &&
      consumeSavebackReward(savebackRewards, (record.symbol ?? '').trim(), -amountCents, occurredAt)
    ) {
      // Remembered like any other row, so a repeat of this line later in the
      // file is a repeat rather than a second purchase with no reward left.
      seen.add(record.transaction_id);
      ignoredSaveback++;
      continue;
    }

    // The user's rule, applied before anything else: incoming money is not a
    // transaction this app is for.
    if (!Number.isFinite(amountCents) || amountCents >= 0) {
      ignoredIncoming++;
      continue;
    }

    const externalId = record.transaction_id;
    const typed = record.entered === 'typed';
    // Both against the database and within this file: an export can repeat.
    // A typed row is known by its own id, not by a bank's.
    if (imported.has(externalId) || seen.has(externalId) || (typed && rowIds.has(externalId))) {
      alreadyPresent++;
      // Only the database's copy marks where the last import reached; a line
      // repeated within this file says nothing about earlier imports.
      if (imported.has(externalId) && Number.isFinite(occurredAt)) {
        latestImportedAt = latestImportedAt === null ? occurredAt : Math.max(latestImportedAt, occurredAt);
      }
      continue;
    }
    seen.add(externalId);

    const raw = record.name || record.description || '';
    const merchant = merchantName(raw);
    const key = merchantKey(raw);

    let categoryId: string | null = null;
    let via: ImportRow['via'] = null;
    if (isSecuritiesPurchase({ type: record.type ?? '', category: record.category ?? '' })) {
      categoryId = byName.get('Investment') ?? null;
      via = 'trading';
    }
    if (!categoryId && memory.has(key)) {
      categoryId = memory.get(key) ?? null;
      via = 'memory';
    }
    // A category column naming a category this app actually has. That is what
    // our own export writes, so this is the rule that makes a backup restore
    // into the same rows rather than into a review queue of everything.
    //
    // Below the memory deliberately: in a *bank's* export this column is the
    // bank's guess, and a guess must not outrank a decision the user has made.
    // On a fresh restore the memory is empty, so this still wins there.
    if (!categoryId && record.category) {
      categoryId = byName.get(record.category) ?? null;
      via = categoryId ? 'named' : null;
    }
    if (!categoryId) {
      const name = categoryForMcc(record.mcc_code ?? '');
      categoryId = name ? byName.get(name) ?? null : null;
      via = categoryId ? 'mcc' : null;
    }

    // Only ever a flag. Two runs to the same shop in one afternoon are a real
    // pair, so the
    // decision belongs to the person who was there.
    const match = handEntered.find(
      (row) =>
        row.amount_cents === amountCents &&
        Math.abs(row.occurred_at - occurredAt) <= FUZZY_WINDOW_MS &&
        merchantKey(row.merchant) === key,
    );

    rows.push({
      externalId,
      typed,
      merchant,
      key,
      amountCents,
      occurredAt,
      note: record.note || originalAmountNote(record),
      categoryId,
      via,
      duplicateOf: match ? { merchant: match.merchant, occurredAt: match.occurred_at } : null,
      // A possible duplicate starts skipped: not double-counting is the safer
      // default, and it is one tap to keep.
      skip: match !== undefined,
      decided: false,
      ...readSplit(record),
      recurring: readSchedule(record),
    });
  }

  return { rows, ignoredIncoming, alreadyPresent, ignoredSaveback, latestImportedAt };
}

/**
 * The app is euro-only, so a foreign charge keeps what it was in the note. Only
 * consulted when the file has no `note` column of its own — our export writes
 * the note it already stored, which is usually this string from a past import.
 */
function originalAmountNote(record: Record<string, string>): string | null {
  const original = record.original_amount;
  const currency = record.original_currency;
  if (!original || !currency) return null;
  const figure = Math.abs(Number.parseFloat(original));
  if (!Number.isFinite(figure)) return null;
  return `${figure.toFixed(2)} ${currency}`;
}
