import { newer, stableJson } from '../apply';
import { acknowledgeable } from '../outbox';
import type { Change } from '../types';

describe('newer', () => {
  it('lets the later write win', () => {
    expect(newer({ id: 'a', updated_at: 2 }, { id: 'a', updated_at: 1 })).toBe(true);
    expect(newer({ id: 'a', updated_at: 1 }, { id: 'a', updated_at: 2 })).toBe(false);
  });

  it('breaks a tie the same way from either side', () => {
    const left = { id: 'a', updated_at: 5, value: 'x' };
    const right = { id: 'a', updated_at: 5, value: 'y' };
    expect(newer(left, right)).not.toBe(newer(right, left));
  });

  it('does not count a row as newer than itself, so a pull of our own push is a no-op', () => {
    const row = { id: 'a', updated_at: 5, value: 'x' };
    expect(newer({ ...row }, row)).toBe(false);
  });
});

describe('stableJson', () => {
  it('ignores key order', () => {
    expect(stableJson({ b: 1, a: 2 })).toBe(stableJson({ a: 2, b: 1 }));
  });
});

describe('acknowledgeable', () => {
  const change = (seq: number): Change => ({ table: 'transactions', rowId: `r${seq}`, op: 'upsert', updatedAt: 0, seq });

  it('acknowledges everything the server took', () => {
    expect(acknowledgeable([change(3), change(1), change(7)], [1, 3, 7])).toBe(7);
  });

  it('stops before the first refusal, so a refused change is never dropped', () => {
    expect(acknowledgeable([change(1), change(3), change(7)], [1, 7])).toBe(1);
  });

  it('acknowledges nothing when the first change was refused', () => {
    expect(acknowledgeable([change(1), change(3)], [3])).toBeNull();
  });
});
