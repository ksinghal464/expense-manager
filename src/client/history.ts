import type { TxView } from '../shared/types';

export const PAGE_SIZE = 500;
const MAX_ATTEMPTS = 3;

export type HistoryPage = { rows: TxView[]; total: number };

/**
 * Load every transaction. The first page says how many there are, so the rest
 * are fetched in parallel. `onFirst` gets the newest page as soon as it arrives.
 *
 * A save or delete while pages are in flight shifts the later offsets, which can
 * repeat one row and skip another. That shows up as differing totals or a wrong
 * number of distinct rows, and the load is then repeated.
 */
export async function loadHistory(
  fetchPage: (offset: number) => Promise<HistoryPage>,
  onFirst?: (rows: TxView[]) => void
): Promise<TxView[]> {
  let rows: TxView[] = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const first = await fetchPage(0);
    if (attempt === 0) onFirst?.(first.rows);
    const pageCount = Math.ceil(first.total / PAGE_SIZE);
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, pageCount - 1) }, (_, i) => fetchPage((i + 1) * PAGE_SIZE))
    );
    const byId = new Map<string, TxView>();
    for (const page of [first, ...rest]) for (const t of page.rows) byId.set(t.id, t);
    rows = [...byId.values()];
    if (rows.length === first.total && rest.every((p) => p.total === first.total)) break;
  }
  return rows;
}
