import { describe, expect, it } from 'vitest';
import { loadHistory, PAGE_SIZE } from '../client/history';
import type { TxView } from '../shared/types';

const make = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t${i}` }) as TxView);
const server = (get: () => TxView[]) => async (offset: number) => {
  const all = get();
  return { rows: all.slice(offset, offset + PAGE_SIZE), total: all.length };
};

describe('loadHistory', () => {
  it('returns every row in order, asking for the later pages in parallel', async () => {
    const all = make(PAGE_SIZE * 3 + 20);
    const page = server(() => all);
    let active = 0;
    let peak = 0;
    let first: TxView[] = [];
    const rows = await loadHistory(
      async (offset) => {
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 1));
        active--;
        return page(offset);
      },
      (r) => (first = r)
    );
    expect(rows).toEqual(all);
    expect(first).toHaveLength(PAGE_SIZE);
    expect(peak).toBe(3);
  });

  it.each([0, 1, PAGE_SIZE])('makes a single request for %i rows', async (n) => {
    let calls = 0;
    const page = server(() => make(n));
    expect(await loadHistory((o) => (calls++, page(o)))).toHaveLength(n);
    expect(calls).toBe(1);
  });

  it.each([
    ['added', (all: TxView[]) => [{ id: 'new' } as TxView, ...all]],
    ['deleted', (all: TxView[]) => all.slice(1)],
    // Same total: a date edit moves a row from the last page to the first.
    ['moved', (all: TxView[]) => [all[all.length - 1], ...all.slice(0, -1)]],
  ])('loads again when a row is %s between pages', async (_name, change) => {
    let all = make(PAGE_SIZE + 10);
    const page = server(() => all);
    let calls = 0;
    const rows = await loadHistory(async (offset) => {
      const res = await page(offset);
      if (++calls === 1) all = change(all);
      return res;
    });
    expect(rows).toEqual(all);
  });
});
