import type { SQLiteDatabase } from 'expo-sqlite';
import { applyRemote } from '../apply';
import type { Change } from '../types';

type Row = Record<string, unknown>;

/**
 * Just enough of SQLite for `applyRemote`: rows by id per table, and the two
 * natural-key lookups it makes. Columns come from the rows seeded or inserted.
 */
function fakeDb(tables: Record<string, Row[]>) {
  const store = new Map(Object.entries(tables).map(([name, rows]) => [name, new Map(rows.map((r) => [r.id as string, r]))]));
  const table = (name: string) => store.get(name) ?? store.set(name, new Map()).get(name)!;
  const COLUMNS: Record<string, string[]> = {
    budgets: ['id', 'updated_at', 'deleted_at', 'owner_id', 'month', 'category_id', 'limit_cents'],
    transactions: ['id', 'updated_at', 'deleted_at', 'owner_id', 'account_id', 'category_id', 'merchant',
      'amount_cents', 'occurred_at', 'note', 'external_id', 'split_id', 'split_index', 'recurring_id'],
  };

  const db = {
    execAsync: async () => undefined,
    getFirstAsync: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('MAX(seq)')) return { seq: 0 };
      const name = /FROM (\w+)/.exec(sql)![1];
      return table(name).get(params[0] as string) ?? null;
    },
    getAllAsync: async (sql: string, params: unknown[] = []) => {
      const info = /PRAGMA table_info\((\w+)\)/.exec(sql);
      if (info) return COLUMNS[info[1]].map((name) => ({ name }));
      if (sql.includes('FROM budgets WHERE month')) {
        const [month, category, id] = params;
        return [...table('budgets').values()].filter(
          (r) => r.month === month && (r.category_id ?? '') === category && r.id !== id,
        );
      }
      if (sql.includes('FROM transactions') && sql.includes('recurring_id = ?')) {
        const [recurring, at, index, id] = params;
        return [...table('transactions').values()].filter(
          (r) => r.recurring_id === recurring && r.occurred_at === at && (r.split_index ?? 0) === index &&
            r.deleted_at == null && r.id !== id,
        );
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
    runAsync: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('DELETE FROM outbox')) return;
      const del = /^DELETE FROM (\w+) WHERE id = \?/.exec(sql);
      if (del) return void table(del[1]).delete(params[0] as string);
      const ins = /INSERT INTO (\w+) \(([^)]+)\)/.exec(sql);
      if (ins) {
        const names = ins[2].split(', ');
        const row = Object.fromEntries(names.map((n, i) => [n, params[i]]));
        return void table(ins[1]).set(row.id as string, row);
      }
      throw new Error(`Unexpected write: ${sql}`);
    },
  };
  return { db: db as unknown as SQLiteDatabase, rows: (name: string) => [...table(name).values()] };
}

const remote = (table: Change['table'], row: Row): Change => ({
  table,
  rowId: row.id as string,
  op: 'upsert',
  updatedAt: row.updated_at as number,
  row,
});

const budget = (id: string, updated_at: number, limit_cents: number): Row => ({
  id, updated_at, deleted_at: null, owner_id: null, month: '2026-11', category_id: null, limit_cents,
});

describe('applyRemote', () => {
  it('takes a newer row and keeps a newer local one', async () => {
    const { db, rows } = fakeDb({ budgets: [budget('a', 10, 100)] });
    await applyRemote(db, [remote('budgets', budget('a', 20, 200))]);
    expect(rows('budgets')[0].limit_cents).toBe(200);

    await applyRemote(db, [remote('budgets', budget('a', 5, 50))]);
    expect(rows('budgets')[0].limit_cents).toBe(200);
  });

  it('keeps one budget per month when two devices each made one, and reports the loser', async () => {
    const { db, rows } = fakeDb({ budgets: [budget('mine', 10, 100)] });
    const removals = await applyRemote(db, [remote('budgets', budget('theirs', 20, 200))]);

    expect(rows('budgets').map((r) => r.id)).toEqual(['theirs']);
    expect(removals).toEqual([{ table: 'budgets', rowId: 'mine' }]);
  });

  it('refuses an older rival budget and asks for it to be removed upstream', async () => {
    const { db, rows } = fakeDb({ budgets: [budget('mine', 30, 300)] });
    const removals = await applyRemote(db, [remote('budgets', budget('theirs', 20, 200))]);

    expect(rows('budgets').map((r) => r.id)).toEqual(['mine']);
    expect(removals).toEqual([{ table: 'budgets', rowId: 'theirs' }]);
  });

  it('keeps one booking of an occurrence two devices both booked, whole group by whole group', async () => {
    const part = (id: string, split_id: string, split_index: number, occurred_at: number): Row => ({
      id, updated_at: 1, deleted_at: null, owner_id: null, account_id: 'acct', category_id: null,
      merchant: 'Insurance', amount_cents: -100, occurred_at, note: null, external_id: null,
      split_id, split_index, recurring_id: 'sched',
    });
    const { db, rows } = fakeDb({ transactions: [part('m0', 'zzz', 0, 1), part('m1', 'zzz', 1, 2)] });

    await applyRemote(db, [
      remote('transactions', part('t0', 'aaa', 0, 1)),
      remote('transactions', part('t1', 'aaa', 1, 2)),
    ]);

    expect(rows('transactions').map((r) => r.split_id)).toEqual(['aaa', 'aaa']);
  });

  it('removes a row the server deleted', async () => {
    const { db, rows } = fakeDb({ budgets: [budget('a', 10, 100)] });
    await applyRemote(db, [{ table: 'budgets', rowId: 'a', op: 'delete', updatedAt: 0 }]);
    expect(rows('budgets')).toEqual([]);
  });
});
