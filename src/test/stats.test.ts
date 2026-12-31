import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import * as server from '../worker/aggregate';
import { route } from '../worker/routes';
import type { Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';
import {
  accountBalances,
  axisTicks,
  compactMoney,
  entityTotals,
  monthlyTotals,
  pieSlices,
  trendMonths,
  resolvePie,
  rangeStats,
} from '../client/stats';
import { DEFAULT_LAYOUT, parseLayout } from '../client/dashboardLayout';
import type { Account, CategoryTotal, TxView } from '../shared/types';

// Repeatable pseudo-random data with refunds, transfers, deleted rows and
// entries right on month boundaries, checked against the server's own SQL.
let db: DatabaseSync;
let env: Env;
let txs: TxView[];
const NOW = Date.parse('2026-03-10T06:00:00.000Z');

beforeAll(async () => {
  ({ db, env } = sqliteEnv());
  db.exec(
    'DELETE FROM payment_methods; DELETE FROM accounts; DELETE FROM categories; DELETE FROM payees;'
  );
  const at = '2026-01-01T00:00:00.000Z';
  const run = (sql: string, ...v: any[]) => db.prepare(sql).run(...v);
  for (const [id, open] of [
    ['A', 5000],
    ['B', -700],
  ] as const) {
    run(
      'INSERT INTO accounts (id,name,opening_balance_minor,opening_balance_at,created_at,updated_at) VALUES (?,?,?,?,?,?)',
      id,
      `Account ${id}`,
      open,
      at,
      at,
      at
    );
    run(
      'INSERT INTO payment_methods (id,account_id,name,created_at,updated_at) VALUES (?,?,?,?,?)',
      `M${id}`,
      id,
      `Method ${id}`,
      at,
      at
    );
  }
  for (const p of ['P1', 'P2', 'P3'])
    run('INSERT INTO payees (id,name,created_at,updated_at) VALUES (?,?,?,?)', p, p, at, at);

  let seed = 7;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const insert = (r: Record<string, unknown>) => {
    const row = { status: 'cleared', created_at: at, updated_at: at, ...r };
    const keys = Object.keys(row);
    run(
      `INSERT INTO transactions (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,
      ...Object.values(row)
    );
  };
  const boundary = Date.parse('2026-02-28T18:30:00.000Z'); // 1 March, 00:00 IST
  for (let i = 0; i < 400; i++) {
    const ms = i < 6 ? boundary + (i - 3) * 1000 : NOW - rnd(200 * 24 * 3600) * 1000;
    const occurred_at = new Date(ms).toISOString();
    const account = rnd(2) ? 'A' : 'B';
    const amount = 100 + rnd(90000);
    const id = `t${i}`;
    const deleted_at = rnd(15) === 0 ? at : null;
    if (i % 25 === 0) {
      run(
        "INSERT INTO transfers (id,from_account_id,to_account_id,amount_minor,occurred_at,created_at,updated_at) VALUES (?,'A','B',?,?,?,?)",
        `x${i}`,
        amount,
        occurred_at,
        at,
        at
      );
      const leg = { amount_minor: amount, occurred_at, transfer_id: `x${i}` };
      insert({ id, account_id: 'A', transaction_type: 'expense', ...leg });
      insert({ id: `${id}b`, account_id: 'B', transaction_type: 'income', ...leg });
      continue;
    }
    const expense = rnd(3) > 0;
    insert({
      id,
      account_id: account,
      payment_method_id: rnd(4) ? `M${account}` : null,
      payee_id: rnd(4) ? `P${1 + rnd(3)}` : null,
      transaction_type: expense ? 'expense' : 'income',
      amount_minor: amount,
      occurred_at,
      deleted_at,
    });
    if (expense && rnd(5) === 0)
      insert({
        id: `${id}r`,
        account_id: rnd(2) ? 'A' : 'B',
        transaction_type: 'income',
        amount_minor: 1 + rnd(amount),
        occurred_at: new Date(Math.min(NOW, ms + rnd(40) * 86400000)).toISOString(),
        refunds_transaction_id: id,
      });
  }
  const url = new URL('https://example.test/api/transactions?limit=500');
  txs = (await (await route(new Request(url), url, env)).json()) as TxView[];
  expect(txs.length).toBeGreaterThan(400);
});
afterAll(() => db.close());

const ranges: [string, string | null][] = [
  ['1970-01-01T00:00:00.000Z', null],
  ['2026-01-31T18:30:00.000Z', '2026-02-28T18:30:00.000Z'],
  ['2026-02-28T18:30:00.000Z', null],
];
const scopes = [undefined, 'A', 'B'];
const byKey = (rows: CategoryTotal[]) =>
  Object.fromEntries(rows.map((r) => [`${r.id}|${r.name}`, r.total]));

describe('totals match the server', () => {
  it('income, expense and refunds', async () => {
    for (const [from, to] of ranges)
      for (const acct of scopes)
        expect(rangeStats(txs, from, to, acct)).toEqual(
          await server.rangeStats(env, from, to, acct)
        );
  });

  it('payment methods and payees', async () => {
    for (const [from, to] of ranges)
      for (const accountId of scopes)
        for (const by of ['method', 'payee'] as const)
          for (const type of ['expense', 'income'] as const) {
            const want = await server.entityBreakdown(env, by, from, to, { accountId, type });
            expect(byKey(entityTotals(txs, by, from, to, accountId, type))).toEqual(byKey(want));
          }
  });

  it('account balances', async () => {
    const want = (await server.buildDashboard(env)).balances;
    const accounts = db.prepare('SELECT * FROM accounts ORDER BY name').all() as any as Account[];
    expect(accountBalances(accounts, txs).map((a) => a.balance_minor)).toEqual(
      want.map((a) => a.balance_minor)
    );
  });

  it('each month of the trend', async () => {
    const months = monthlyTotals(txs, 12, undefined, NOW);
    expect(months.map((m) => m.short).join(' ')).toBe(
      'Apr May Jun Jul Aug Sep Oct Nov Dec Jan Feb Mar'
    );
    for (const m of months) {
      const { income, expense } = await server.rangeStats(env, m.from, m.to);
      expect([m.label, m.income, m.expense]).toEqual([m.label, income, expense]);
    }
  });
});

describe('trendMonths', () => {
  const on = (...dates: string[]) =>
    dates.map(
      (d, i) => ({ account_id: i ? 'b' : 'a', occurred_at: `${d}T06:00:00.000Z` }) as TxView
    );
  it('reaches back to the first entry of the chosen account, at least six months', () => {
    const list = on('2026-02-01', '2024-03-31');
    expect(trendMonths(list, undefined, NOW)).toBe(25);
    expect(trendMonths(list, 'a', NOW)).toBe(6);
    expect(trendMonths([], undefined, NOW)).toBe(6);
    expect(trendMonths(on('0202-01-01'), undefined, NOW)).toBe(240);
  });
  it('leaves out nothing: the months add up to all spending so far', () => {
    const months = monthlyTotals(txs, trendMonths(txs, undefined, NOW), undefined, NOW);
    const all = rangeStats(txs, '1970', months[months.length - 1].to).expense;
    expect(months.reduce((s, m) => s + m.expense, 0)).toBe(all);
  });
});

describe('axis', () => {
  it('uses round steps that cover the maximum', () => {
    expect(axisTicks(0)).toEqual([0]);
    expect(axisTicks(9_300)).toEqual([0, 2500, 5000, 7500, 10000]);
    for (const max of [1, 37, 999, 123456, 98765432])
      expect(axisTicks(max).at(-1)!).toBeGreaterThanOrEqual(max);
  });
  it('shortens in Indian units', () => {
    expect([50_000, 1_250_000, 15_000_000, 2_000_000_000].map(compactMoney)).toEqual([
      '₹500',
      '₹12.5K',
      '₹1.5L',
      '₹2Cr',
    ]);
  });
});

describe('parseLayout', () => {
  it('falls back to the default and ignores unknown cards', () => {
    expect(parseLayout(null)).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{broken')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('null')).toEqual(DEFAULT_LAYOUT);
    expect(parseLayout('{"totals":[],"cards":["payee","pace","trend"]}')).toEqual({
      totals: [],
      customWidgets: [],
      cards: ['trend', 'payee'],
    });
  });
});

describe('category pie', () => {
  const group = (name: string, total: number, children: [string, number][] = []) => ({
    id: name,
    name,
    total,
    includeSubcategories: true,
    children: children.map(([n, t]) => ({ id: n, name: n, total: t })),
  });
  const groups = [
    group('Food', 500, [
      ['Groceries', 300],
      ['Dining', 200],
    ]),
    group('Refunded', -50),
    ...[90, 80, 70, 60, 50, 40, 10].map((t) => group(`C${t}`, t)),
  ];

  it('keeps the six largest and folds the others, without losing any amount', () => {
    const { slices, total } = pieSlices(resolvePie(groups, []).nodes);
    expect(slices.map((s) => [s.node.name, s.node.total, s.slot])).toEqual([
      ['Food', 500, 1],
      ['C90', 90, 2],
      ['C80', 80, 3],
      ['C70', 70, 4],
      ['C60', 60, 5],
      ['C50', 50, 6],
      ['2 smaller', 50, 0],
    ]);
    expect(total).toBe(900);
    expect(slices.reduce((s, x) => s + x.share, 0)).toBeCloseTo(1);
  });

  it('opens a category and the folded rest, and backs out when a category is gone', () => {
    const names = (path: string[], from = groups) =>
      pieSlices(resolvePie(from, path).nodes).slices.map((s) => s.node.name);
    expect(names(['Food|Food'])).toEqual(['Groceries', 'Dining']);
    expect(names(['rest'])).toEqual(['C40', 'C10']);
    expect(resolvePie(groups.slice(1), ['Food|Food']).trail).toEqual([]);
    const only = pieSlices(resolvePie([group('Refunded', -50)], []).nodes);
    expect([only.slices, only.total, only.refunded.map((n) => n.name)]).toEqual([
      [],
      0,
      ['Refunded'],
    ]);
  });
});
