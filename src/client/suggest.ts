import type { Category, TxType, TxView } from '../shared/types';

const norm = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Category most often used with this payee for this type, learned from past
 * transactions; ties go to the most recently used. '' when there's no history.
 */
export function suggestCategory(
  transactions: TxView[],
  categories: Category[],
  payee: string,
  type: TxType
): string {
  const key = norm(payee);
  if (!key) return '';
  const usable = new Set(
    categories
      .filter((c) => c.is_active && !c.deleted_at && (c.kind === 'both' || c.kind === type))
      .map((c) => c.id)
  );
  const stats = new Map<string, { n: number; last: string }>();
  for (const t of transactions) {
    if (t.deleted_at || t.transfer_id || t.is_split_parent || t.transaction_type !== type) continue;
    if (!t.category_id || !usable.has(t.category_id)) continue;
    if (!t.payee_name || norm(t.payee_name) !== key) continue;
    const s = stats.get(t.category_id) || { n: 0, last: '' };
    s.n++;
    if (t.occurred_at > s.last) s.last = t.occurred_at;
    stats.set(t.category_id, s);
  }
  let best = '';
  let top = { n: 0, last: '' };
  for (const [id, s] of stats) {
    if (s.n > top.n || (s.n === top.n && s.last > top.last)) {
      best = id;
      top = s;
    }
  }
  return best;
}
