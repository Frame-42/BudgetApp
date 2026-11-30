import type { SQLiteDatabase } from 'expo-sqlite';
import { transactionsToCsv, type ExportRow } from '../csv';
import { buildImportPlan } from '../../import/plan';

/** An empty app: no categories beyond Housing, no memory, nothing imported yet. */
const emptyDb = () =>
  ({
    getAllAsync: jest.fn(async (source: string): Promise<unknown[]> => {
      if (source.includes('FROM categories')) {
        return [{ id: 'housing', name: 'Housing', archived: 0, sort_order: 0 }];
      }
      return [];
    }),
  }) as unknown as SQLiteDatabase;

const base = (overrides: Partial<ExportRow>): ExportRow => ({
  occurredAt: new Date(2026, 8, 3, 10).getTime(),
  amountCents: -1000,
  merchant: 'Shop',
  category: 'Housing',
  note: null,
  transactionId: 'row',
  typed: false,
  split: null,
  repeat: null,
  ...overrides,
});

describe('the export round-trip', () => {
  it('brings a split back as one group, in order', async () => {
    const csv = transactionsToCsv([
      base({ transactionId: 'a', amountCents: -334, split: { id: 'grp', index: 0 } }),
      base({ transactionId: 'b', amountCents: -333, split: { id: 'grp', index: 1 } }),
    ]);

    const plan = await buildImportPlan(emptyDb(), csv);

    expect(plan.rows.map((row) => [row.splitId, row.splitIndex])).toEqual([
      ['grp', 0],
      ['grp', 1],
    ]);
  });

  it('brings a schedule back exactly, stopped or running', async () => {
    const anchorAt = new Date(2026, 0, 31, 9).getTime();
    const nextDueAt = new Date(2026, 9, 31, 9).getTime();
    const csv = transactionsToCsv([
      base({
        transactionId: 'rent',
        repeat: { id: 'sched', cadence: 'month', anchorAt, nextDueAt, amountCents: -180000, splitMonths: 1 },
      }),
      base({
        transactionId: 'gym',
        repeat: { id: 'old', cadence: 'week', anchorAt, nextDueAt: null, amountCents: -2550, splitMonths: 3 },
      }),
    ]);

    const plan = await buildImportPlan(emptyDb(), csv);

    expect(plan.rows.map((row) => row.recurring)).toEqual([
      { id: 'sched', cadence: 'month', anchorAt, nextDueAt, amountCents: -180000, splitMonths: 1 },
      { id: 'old', cadence: 'week', anchorAt, nextDueAt: null, amountCents: -2550, splitMonths: 3 },
    ]);
  });

  it('leaves a bank file, which has none of these columns, as plain rows', async () => {
    const csv = ['datetime,amount,name,transaction_id', '2026-09-01T10:00:00+02:00,-5.00,Shop,x'].join('\n');

    const [row] = (await buildImportPlan(emptyDb(), csv)).rows;

    expect([row.splitId, row.splitIndex, row.recurring]).toEqual([null, null, null]);
  });

  it('drops a schedule it cannot read rather than guessing at it', async () => {
    const csv = [
      'datetime,amount,name,transaction_id,repeat_id,repeat,repeat_from,repeat_next,repeat_amount',
      '2026-09-01T10:00:00+02:00,-5.00,Shop,x,s,fortnight,2026-01-01T00:00:00+01:00,,-5.00',
    ].join('\n');

    const [row] = (await buildImportPlan(emptyDb(), csv)).rows;

    expect(row.recurring).toBeNull();
  });
});

describe('the round-trip of a typed row', () => {
  it('comes back typed, through the new entered column', async () => {
    const csv = transactionsToCsv([base({ transactionId: 'app-row', typed: true }), base({ transactionId: 'bank-row' })]);

    const plan = await buildImportPlan(emptyDb(), csv);

    expect(plan.rows.map((row) => [row.externalId, row.typed])).toEqual([
      ['app-row', true],
      ['bank-row', false],
    ]);
  });
});
