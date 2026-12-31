import { describe, expect, it } from 'vitest';
import { buildExcel, transactionsToSheet } from '../client/excel';
import type { Category, TxView } from '../shared/types';

const categories = [
  { id: 'food', name: 'Food', parent_id: null },
  { id: 'lunch', name: 'Lunch', parent_id: 'food' },
] as Category[];

const tx = (over: Partial<TxView>) =>
  ({
    id: 'x',
    transaction_type: 'expense',
    amount_minor: 123450,
    occurred_at: '2026-11-24T20:00:00.000Z',
    description: '',
    note: '',
    status: 'cleared',
    category_id: null,
    category_name: null,
    account_name: 'Card',
    ...over,
  }) as TxView;

/** Cell values of the only data row, keyed by column header. */
function row(over: Partial<TxView>) {
  const [header, cells] = transactionsToSheet([tx(over)], categories) as any[][];
  return Object.fromEntries(header.map((h, i) => [h.value, cells[i]]));
}

describe('transactionsToSheet', () => {
  it('writes the IST date and a signed amount as real values', () => {
    const r = row({});
    expect(r.Date).toMatchObject({ value: new Date('2026-11-25T01:30:00Z'), type: Date });
    expect(r.Amount).toMatchObject({ value: -1234.5, type: Number });
    expect(row({ transaction_type: 'income' }).Amount.value).toBe(1234.5);
  });

  it('splits a subcategory from its parent', () => {
    const sub = row({ category_id: 'lunch', category_name: 'Lunch' });
    expect([sub.Category.value, sub.Subcategory.value]).toEqual(['Food', 'Lunch']);
    const top = row({ category_id: 'food', category_name: 'Food' });
    expect([top.Category.value, top.Subcategory]).toEqual(['Food', null]);
    expect(row({}).Category.value).toBe('Uncategorized');
  });

  it('labels transfers and refunds', () => {
    const t = row({ transfer_id: 'T', transfer_counterpart_account_name: 'Bank' });
    expect([t.Type.value, t.Category.value, t['Payee/Payer'].value]).toEqual([
      'Transfer',
      'Transfer',
      'Bank',
    ]);
    expect(row({ transaction_type: 'income', refunds_transaction_id: 'R' }).Type.value).toBe(
      'Refund'
    );
  });

  it('keeps formula-looking text as text', () => {
    expect(row({ description: '=1+1' }).Description).toEqual({ value: '=1+1', type: String });
  });
});

describe('buildExcel', () => {
  it('produces an .xlsx (zip) file', async () => {
    const blob = await buildExcel([tx({ description: 'Lunch' })], categories);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect([...bytes.slice(0, 2)]).toEqual([0x50, 0x4b]); // "PK"
  });
});
