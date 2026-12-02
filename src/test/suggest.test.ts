import { describe, expect, it } from 'vitest';
import { suggestCategory } from '../client/suggest';
import type { Category, TxView } from '../shared/types';

const cat = (id: string, kind: Category['kind'] = 'expense'): Category =>
  ({
    id,
    name: id,
    parent_id: null,
    kind,
    sort_order: 0,
    is_active: 1,
    deleted_at: null,
  }) as Category;

const tx = (over: Partial<TxView>): TxView =>
  ({
    id: Math.random().toString(),
    transaction_type: 'expense',
    category_id: 'food',
    payee_name: 'Swiggy',
    occurred_at: '2026-01-01T00:00:00.000Z',
    transfer_id: null,
    is_split_parent: 0,
    deleted_at: null,
    ...over,
  }) as TxView;

const cats = [cat('food'), cat('travel'), cat('salary', 'income'), cat('misc', 'both')];

describe('suggestCategory', () => {
  it('returns empty without a payee or history', () => {
    expect(suggestCategory([tx({})], cats, '', 'expense')).toBe('');
    expect(suggestCategory([tx({})], cats, 'Zomato', 'expense')).toBe('');
  });

  it('learns from a single past entry, ignoring case and spaces', () => {
    expect(suggestCategory([tx({})], cats, '  swiggy ', 'expense')).toBe('food');
  });

  it('picks the most used category', () => {
    const list = [
      tx({ category_id: 'food' }),
      tx({ category_id: 'food' }),
      tx({ category_id: 'travel', occurred_at: '2026-06-01T00:00:00.000Z' }),
    ];
    expect(suggestCategory(list, cats, 'Swiggy', 'expense')).toBe('food');
  });

  it('breaks ties by the most recent use', () => {
    const list = [
      tx({ category_id: 'food', occurred_at: '2026-01-01T00:00:00.000Z' }),
      tx({ category_id: 'travel', occurred_at: '2026-03-01T00:00:00.000Z' }),
    ];
    expect(suggestCategory(list, cats, 'Swiggy', 'expense')).toBe('travel');
  });

  it('skips deleted rows, transfers, split parents, other types and unusable categories', () => {
    const list = [
      tx({ category_id: 'travel', deleted_at: '2026-01-02T00:00:00.000Z' }),
      tx({ category_id: 'travel', transfer_id: 't1' }),
      tx({ category_id: 'travel', is_split_parent: 1 }),
      tx({ category_id: 'travel', transaction_type: 'income' }),
      tx({ category_id: 'gone' }),
      tx({ category_id: 'gone' }),
      tx({ category_id: 'food' }),
    ];
    expect(suggestCategory(list, cats, 'Swiggy', 'expense')).toBe('food');
  });

  it('keeps expense and income separate', () => {
    const list = [tx({ transaction_type: 'income', category_id: 'salary', payee_name: 'Acme' })];
    expect(suggestCategory(list, cats, 'Acme', 'income')).toBe('salary');
    expect(suggestCategory(list, cats, 'Acme', 'expense')).toBe('');
  });
});
