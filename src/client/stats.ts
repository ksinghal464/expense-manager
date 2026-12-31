import { istDateTimeToUTC, IST_OFFSET_MS } from '../shared/period';
import { TRANSFER_BUCKET_ID, TRANSFER_BUCKET_NAME } from '../shared/types';
import type { Account, CategoryTotal, TxView } from '../shared/types';

// Dashboard totals worked out from the in-memory history, so they need no
// request. The rules mirror src/worker/aggregate.ts (stats.test.ts compares the
// two): refunds reduce expense and are never income; transfer legs count.

export type RangeStats = { income: number; expense: number; refunded: number };

/** How much a row adds to expense and to income. */
function effect(t: TxView): { income: number; expense: number } {
  if (t.transaction_type === 'expense') return { income: 0, expense: t.amount_minor };
  return t.refunds_transaction_id
    ? { income: 0, expense: -t.amount_minor }
    : { income: t.amount_minor, expense: 0 };
}

const inScope = (t: TxView, from: string, to: string | null, accountId?: string) =>
  t.occurred_at >= from &&
  (!to || t.occurred_at < to) &&
  (!accountId || t.account_id === accountId);

export function rangeStats(
  txs: TxView[],
  from: string,
  to: string | null,
  accountId?: string
): RangeStats {
  const out = { income: 0, expense: 0, refunded: 0 };
  for (const t of txs) {
    if (!inScope(t, from, to, accountId)) continue;
    const e = effect(t);
    out.income += e.income;
    out.expense += e.expense;
    if (e.expense < 0) out.refunded -= e.expense;
  }
  return out;
}

export function accountBalances(accounts: Account[], txs: TxView[]): Account[] {
  const sums = new Map<string, number>();
  for (const t of txs) {
    const signed = t.transaction_type === 'income' ? t.amount_minor : -t.amount_minor;
    sums.set(t.account_id, (sums.get(t.account_id) ?? 0) + signed);
  }
  return accounts.map((a) => ({
    ...a,
    balance_minor: a.opening_balance_minor + (sums.get(a.id) ?? 0),
  }));
}

/** Totals per payment method or payee, largest first. A refund reduces the refunded expense's bucket. */
export function entityTotals(
  txs: TxView[],
  by: 'method' | 'payee',
  from: string,
  to: string | null,
  accountId: string | undefined,
  type: 'expense' | 'income'
): CategoryTotal[] {
  const byId = new Map(txs.map((t) => [t.id, t]));
  const totals = new Map<string, CategoryTotal>();
  for (const t of txs) {
    if (!inScope(t, from, to, accountId)) continue;
    const amount = effect(t)[type];
    if (!amount) continue;
    const source = t.refunds_transaction_id ? byId.get(t.refunds_transaction_id) : t;
    if (!source) continue;
    let id = by === 'method' ? source.payment_method_id : source.payee_id;
    let name =
      by === 'method'
        ? source.payment_method_name || 'No payment method'
        : source.payee_name || 'No payee';
    if (by === 'payee' && source.transfer_id) {
      id = TRANSFER_BUCKET_ID;
      name = TRANSFER_BUCKET_NAME;
    }
    const row = totals.get(id ?? '');
    if (row) row.total += amount;
    else totals.set(id ?? '', { id, name, total: amount });
  }
  return [...totals.values()].sort((a, b) => b.total - a.total);
}

/** IST year, month (0-based) and day of an instant. */
function istParts(ms: number): { y: number; m: number; d: number } {
  const w = new Date(ms + IST_OFFSET_MS);
  return { y: w.getUTCFullYear(), m: w.getUTCMonth(), d: w.getUTCDate() };
}

/** UTC instant of the start of an IST month; `m` may run outside 0–11. */
function monthStart(y: number, m: number): string {
  return istDateTimeToUTC(new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10));
}

const MONTHS = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ');

export type MonthTotal = {
  /** "Dec" */
  short: string;
  /** "Dec 2026" */
  label: string;
  from: string;
  to: string;
  income: number;
  expense: number;
};

/** Income and expense for each of the last `count` months, oldest first, ending with this one. */
export function monthlyTotals(
  txs: TxView[],
  count: number,
  accountId?: string,
  nowMs = Date.now()
): MonthTotal[] {
  const now = istParts(nowMs);
  const months = Array.from({ length: count }, (_, i): MonthTotal => {
    const first = new Date(Date.UTC(now.y, now.m - (count - 1 - i), 1));
    const [y, m] = [first.getUTCFullYear(), first.getUTCMonth()];
    return {
      short: MONTHS[m],
      label: `${MONTHS[m]} ${y}`,
      from: monthStart(y, m),
      to: monthStart(y, m + 1),
      income: 0,
      expense: 0,
    };
  });
  const firstIndex = now.y * 12 + now.m - (count - 1);
  for (const t of txs) {
    if (!inScope(t, months[0].from, months[count - 1].to, accountId)) continue;
    const p = istParts(Date.parse(t.occurred_at));
    const e = effect(t);
    const month = months[p.y * 12 + p.m - firstIndex];
    month.income += e.income;
    month.expense += e.expense;
  }
  return months;
}

export type Pace = {
  /** Running expense total at the end of each day, from day 1 up to today. */
  current: number[];
  /** The same for every day of last month. */
  previous: number[];
  currentLabel: string;
  previousLabel: string;
  /** Last month's running total on today's date (its last day if it was shorter). */
  previousSoFar: number;
};

export function spendingPace(txs: TxView[], accountId?: string, nowMs = Date.now()): Pace {
  const now = istParts(nowMs);
  const [prevFrom, curFrom, curTo] = [-1, 0, 1].map((n) => monthStart(now.y, now.m + n));
  const running = (from: string, to: string, days: number) => {
    const perDay = new Array<number>(days).fill(0);
    for (const t of txs) {
      if (!inScope(t, from, to, accountId)) continue;
      const day = istParts(Date.parse(t.occurred_at)).d;
      if (day <= days) perDay[day - 1] += effect(t).expense;
    }
    let sum = 0;
    return perDay.map((v) => (sum += v));
  };
  const prev = new Date(Date.UTC(now.y, now.m, 0)); // last day of last month
  const previous = running(prevFrom, curFrom, prev.getUTCDate());
  return {
    current: running(curFrom, curTo, now.d),
    previous,
    currentLabel: MONTHS[now.m],
    previousLabel: MONTHS[prev.getUTCMonth()],
    previousSoFar: previous[Math.min(now.d, previous.length) - 1],
  };
}

/** Round axis values from 0 to at least `max` (minor units), in about four steps. */
export function axisTicks(max: number): number[] {
  if (max <= 0) return [0];
  const raw = max / 4;
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((n) => n * pow).find((s) => s >= raw) ?? 10 * pow;
  return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
}

/** Short axis amount in Indian units: ₹500, ₹12K, ₹1.5L, ₹2Cr. */
export function compactMoney(minor: number): string {
  const v = minor / 100;
  const short = (n: number) => String(Number(n.toFixed(2)));
  if (v >= 1e7) return `₹${short(v / 1e7)}Cr`;
  if (v >= 1e5) return `₹${short(v / 1e5)}L`;
  if (v >= 1e3) return `₹${short(v / 1e3)}K`;
  return `₹${short(v)}`;
}

/** One slice of the category pie, or one level inside it. */
export type PieNode = {
  key: string;
  id: string | null;
  name: string;
  total: number;
  includeSubcategories?: boolean;
  /** What choosing this slice shows next. */
  children?: PieNode[];
  /** The "everything smaller" slice, which is not a category of its own. */
  rest?: boolean;
};
export type PieSlice = {
  node: PieNode;
  share: number;
  /** Colour, 1-6; 0 = the rest. */ slot: number;
};

/** Named slices per level: as many colours as stay easy to tell apart. */
export const PIE_SLICES = 6;

/**
 * Slices for one level, largest first, with everything past the sixth folded
 * into one. Amounts at or below zero (refunds larger than the spending) can't
 * be drawn as a share and are returned separately, as `refunded`.
 */
export function pieSlices(nodes: PieNode[]): {
  slices: PieSlice[];
  total: number;
  refunded: PieNode[];
} {
  const positive = foldRest(nodes);
  const total = positive.reduce((s, n) => s + n.total, 0);
  return {
    total,
    refunded: nodes.filter((n) => n.total <= 0),
    slices: positive.map((node, i) => ({
      node,
      share: node.total / total,
      slot: i < PIE_SLICES ? i + 1 : 0,
    })),
  };
}

function foldRest(nodes: PieNode[]): PieNode[] {
  const sorted = nodes.filter((n) => n.total > 0).sort((a, b) => b.total - a.total);
  // A single leftover is shown as itself (in the neutral colour) rather than as "1 smaller".
  if (sorted.length <= PIE_SLICES + 1) return sorted;
  const children = sorted.slice(PIE_SLICES);
  return [
    ...sorted.slice(0, PIE_SLICES),
    {
      key: 'rest',
      id: null,
      name: `${children.length} smaller`,
      total: children.reduce((s, n) => s + n.total, 0),
      children,
      rest: true,
    },
  ];
}

type PieGroup = {
  id: string | null;
  name: string;
  total: number;
  includeSubcategories: boolean;
  children: { id: string | null; name: string; total: number }[];
};

/** Follow `path` (slice keys) into the groups, stopping where it no longer leads anywhere. */
export function resolvePie(
  groups: PieGroup[],
  path: string[]
): { nodes: PieNode[]; trail: PieNode[] } {
  const node = (c: { id: string | null; name: string; total: number }): PieNode => ({
    key: `${c.id ?? ''}|${c.name}`,
    id: c.id,
    name: c.name,
    total: c.total,
  });
  let nodes = groups.map((g): PieNode => ({
    ...node(g),
    includeSubcategories: g.includeSubcategories,
    children: g.children.length
      ? // The amount booked on the category itself; its name is already in the heading.
        g.children.map((c) => (c.id === g.id ? { ...node(c), name: 'No subcategory' } : node(c)))
      : undefined,
  }));
  const trail: PieNode[] = [];
  for (const key of path) {
    const next = foldRest(nodes).find((n) => n.key === key) ?? nodes.find((n) => n.key === key);
    if (!next?.children?.some((c) => c.total > 0)) break;
    trail.push(next);
    nodes = next.children;
  }
  return { nodes, trail };
}
