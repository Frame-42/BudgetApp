import type { SQLiteDatabase } from 'expo-sqlite';
import { commitImport } from '../import';
import type { ImportPlan, ImportRow, ImportSchedule } from '../../import/plan';

/** Records every write; `known` is the recurring ids the database already holds. */
function fakeDb(known: string[] = []) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const db = {
    runAsync: jest.fn(async (sql: string, params: unknown[]) => {
      writes.push({ sql, params });
    }),
    getAllAsync: jest.fn(async (sql: string): Promise<unknown[]> =>
      sql.includes('SELECT id FROM recurring') ? known.map((id) => ({ id })) : [],
    ),
    withTransactionAsync: jest.fn(async (fn: () => Promise<void>) => fn()),
  };
  return { db: db as unknown as SQLiteDatabase, writes };
}

const schedule = (overrides: Partial<ImportSchedule> = {}): ImportSchedule => ({
  id: 'sched',
  cadence: 'month',
  anchorAt: 1000,
  nextDueAt: Date.now() + 1e9,
  amountCents: -180000,
  splitMonths: 1,
  ...overrides,
});

const row = (overrides: Partial<ImportRow>): ImportRow => ({
  externalId: 'x',
  merchant: 'Rent',
  key: 'rent',
  amountCents: -180000,
  occurredAt: 1000,
  note: null,
  categoryId: 'housing',
  via: 'named',
  duplicateOf: null,
  skip: false,
  decided: false,
  typed: false,
  splitId: null,
  splitIndex: null,
  recurring: null,
  ...overrides,
});

const plan = (rows: ImportRow[]): ImportPlan => ({
  rows,
  ignoredIncoming: 0,
  alreadyPresent: 0,
  ignoredSaveback: 0,
  latestImportedAt: null,
});

const inserts = (writes: { sql: string; params: unknown[] }[], table: string) =>
  writes.filter((w) => w.sql.startsWith(`INSERT INTO ${table} `));

describe('commitImport', () => {
  it('restores a schedule once, under the file id, named by its latest occurrence', async () => {
    const { db, writes } = fakeDb();
    await commitImport(
      db,
      plan([
        row({ externalId: 'a', occurredAt: 1000, merchant: 'Old name', recurring: schedule() }),
        row({ externalId: 'b', occurredAt: 2000, merchant: 'Rent', recurring: schedule() }),
      ]),
      'acct',
    );

    const created = inserts(writes, 'recurring');
    expect(created).toHaveLength(1);
    expect(created[0].params).toEqual(expect.arrayContaining(['sched', 'Rent', 'acct']));
    expect(inserts(writes, 'transactions').every((w) => w.params.includes('sched'))).toBe(true);
  });

  it('leaves a schedule this database already has alone, even a stopped one', async () => {
    const { db, writes } = fakeDb(['sched']);
    await commitImport(db, plan([row({ recurring: schedule() })]), 'acct');

    expect(inserts(writes, 'recurring')).toHaveLength(0);
    expect(inserts(writes, 'transactions')).toHaveLength(1);
  });

  it('writes a stopped schedule and stops it again', async () => {
    const { db, writes } = fakeDb();
    await commitImport(db, plan([row({ recurring: schedule({ nextDueAt: null }) })]), 'acct');

    expect(inserts(writes, 'recurring')).toHaveLength(1);
    expect(writes.some((w) => w.sql.startsWith('UPDATE recurring SET deleted_at'))).toBe(true);
  });

  it('restores nothing for a schedule whose every row was skipped', async () => {
    const { db, writes } = fakeDb();
    await commitImport(
      db,
      plan([row({ skip: true, recurring: schedule() }), row({ externalId: 'plain' })]),
      'acct',
    );

    expect(inserts(writes, 'recurring')).toHaveLength(0);
  });
});
