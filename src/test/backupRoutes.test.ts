import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { route } from '../worker/routes';
import type { Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';

// Backup, restore and CSV import against real SQLite with foreign keys on.
let db: DatabaseSync;
let env: Env;
let a1: string;
let a2: string;
let method: string;
let category: string;

async function call(method: string, path: string, body?: unknown) {
  const url = new URL('https://x.test' + path);
  const init: RequestInit = { method, headers: { 'content-type': 'application/json' } };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const r = await route(new Request(url, init), url, env);
  const text = await r.text();
  const isJson = (r.headers.get('content-type') || '').includes('json');
  return { status: r.status, body: (isJson ? JSON.parse(text) : text) as any };
}
const add = async (extra: object = {}) =>
  (
    await call('POST', '/api/transactions', {
      type: 'expense',
      accountId: a1,
      methodId: method,
      categoryId: category,
      amount: 10,
      occurredAt: '2026-01-01T06:00:00Z',
      description: 'Lunch',
      ...extra,
    })
  ).body;
const TABLES = [
  'accounts',
  'categories',
  'payment_methods',
  'payees',
  'tags',
  'transfers',
  'recurring_rules',
  'transactions',
  'transaction_splits',
  'transaction_tags',
  'attachments',
  'description_suggestions',
];
const dump = () =>
  Object.fromEntries(
    TABLES.map((t) => [
      t,
      db
        .prepare(`SELECT * FROM ${t}`)
        .all()
        .map((r) => JSON.stringify(r))
        .sort(),
    ])
  );

beforeEach(async () => {
  ({ db, env } = sqliteEnv());
  a1 = (await call('POST', '/api/accounts', { name: 'Bank' })).body.id;
  a2 = (await call('POST', '/api/accounts', { name: 'Wallet' })).body.id;
  method = (await call('POST', '/api/payment-methods', { name: 'UPI', accountId: a1 })).body.id;
  category = (await call('POST', '/api/categories', { name: 'Misc', kind: 'both' })).body.id;
});
afterEach(() => db.close());

/** A bit of everything, including the shapes that used to break a restore. */
async function fill() {
  const refund = await add({ type: 'income', payee: 'Shop', tags: ['x', 'y'] });
  const expense = await add({ note: 'नोट "quoted" \n line' });
  // The refund is the older row: it is restored before the expense it points at.
  await call('PUT', `/api/transactions/${refund.id}`, { refundsTransactionId: expense.id });
  await add({
    isSplitParent: true,
    splits: [
      { amount: 4, categoryId: category },
      { amount: 6, categoryId: null },
    ],
  });
  const trashed = await add({ tags: ['x'], description: 'Trashed' });
  await call('DELETE', `/api/transactions/${trashed.id}`);
  await call('POST', '/api/transfers', { fromAccountId: a1, toAccountId: a2, amount: 5 });
  await call('POST', '/api/recurring', {
    name: 'Rent',
    type: 'expense',
    accountId: a1,
    methodId: method,
    categoryId: category,
    amount: 5,
    frequency: 'monthly',
    nextDueAt: '2099-01-31T06:00:00Z',
  });
  await call('POST', '/api/attachments', {
    transactionId: expense.id,
    kind: 'image',
    url: 'data:image/png;base64,AAAA',
    fileName: 'r.png',
  });
  // Used by live entries, then deleted.
  await call('DELETE', `/api/categories/${category}`);
  await call('DELETE', `/api/payment-methods/${method}`);
  return { expense, trashed };
}

describe('backup and restore', () => {
  it('brings back exactly what was there, Trash and deleted master data included', async () => {
    await fill();
    const before = dump();
    const backup = (await call('GET', '/api/export/json')).body;
    const r = await call('POST', '/api/import/backup', backup);
    expect(r.status).toBe(200);
    expect(r.body.repaired).toBe(0);
    expect(dump()).toEqual(before);
  });

  it('restores a backup made by earlier versions, which left deleted rows out', async () => {
    const { trashed } = await fill();
    const backup = (await call('GET', '/api/export/json')).body;
    for (const t of ['accounts', 'categories', 'payment_methods', 'transactions'])
      backup.data[t] = backup.data[t].filter((r: any) => !r.deleted_at);
    // A subcategory whose parent was deleted.
    backup.data.categories.push({
      id: 'sub',
      name: 'Sub',
      kind: 'expense',
      parent_id: 'gone',
      created_at: 'x',
      updated_at: 'x',
    });
    const r = await call('POST', '/api/import/backup', backup);
    expect(r.status).toBe(200);
    expect(r.body.repaired).toBeGreaterThan(0);
    const live = 'SELECT COUNT(*) AS n FROM transactions WHERE category_id=?';
    expect(db.prepare(live).get(category)).toEqual({ n: 3 });
    const cat = db.prepare('SELECT name, deleted_at FROM categories WHERE id=?');
    expect(cat.get(category)).toMatchObject({ name: 'Deleted category' });
    expect((cat.get('gone') as any).deleted_at).toBeTruthy();
    expect(db.prepare('SELECT 1 FROM transactions WHERE id=?').get(trashed.id)).toBeUndefined();
    expect(
      db.prepare('SELECT 1 FROM transaction_tags WHERE transaction_id=?').get(trashed.id)
    ).toBeUndefined();
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('leaves the current data untouched when a restore fails part-way', async () => {
    await fill();
    const before = dump();
    const backup = (await call('GET', '/api/export/json')).body;
    // Passes validation, but the database refuses it on the last tables.
    backup.data.transactions[0].status = 'bogus';
    await expect(call('POST', '/api/import/backup', backup)).rejects.toThrow();
    expect(dump()).toEqual(before);
  });
});

describe('CSV import', () => {
  const header = 'Date,Amount,Category,Subcategory,Payment Method,Description,Status,Account,Tag';

  it('replaces everything, with transfers and recurring rules present', async () => {
    await fill();
    const csv = `${header}\n12-07-2026,"-1,200.50",Food,Groceries,UPI,Veg,Cleared,Bank,"a, b"\n`;
    const r = await call('POST', '/api/import/csv?mode=replace', csv);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ inserted: 1, accounts: 1, categories: 2, methods: 1 });
    expect(db.prepare('SELECT amount_minor, description FROM transactions').all()).toEqual([
      { amount_minor: 120050, description: 'Veg' },
    ]);
    expect(dump().transaction_tags).toHaveLength(2);
    expect(dump().transfers).toEqual([]);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it("re-imports the app's own export with the same dates, amounts and balance", async () => {
    await add({ amount: 1234.5, payee: 'Shop', tags: ['x'] });
    await call('POST', '/api/transfers', { fromAccountId: a1, toAccountId: a2, amount: 5 });
    const rows = () =>
      db
        .prepare(
          `SELECT substr(datetime(t.occurred_at,'+330 minutes'),1,10) AS day, t.transaction_type,
             t.amount_minor, a.name FROM transactions t JOIN accounts a ON a.id=t.account_id
           ORDER BY t.amount_minor, t.transaction_type`
        )
        .all();
    const before = rows();
    const csv = (await call('GET', '/api/export/csv')).body;
    expect((await call('POST', '/api/import/csv?mode=replace', csv)).status).toBe(200);
    expect(rows()).toEqual(before);
  });

  it('appends using existing accounts, categories and suggestions', async () => {
    await add();
    const csv = `${header}\n2026-07-12,-10,misc,,upi,LUNCH,Cleared,bank,\n2026-07-12,-10,Misc,,UPI,New,Cleared,Bank,\n`;
    const r = await call('POST', '/api/import/csv', csv);
    expect(r.body).toMatchObject({ inserted: 2, accounts: 0, categories: 0, methods: 0 });
    expect(
      db.prepare('SELECT description, usage_count FROM description_suggestions ORDER BY 1').all()
    ).toEqual([
      { description: 'Lunch', usage_count: 2 },
      { description: 'New', usage_count: 1 },
    ]);
  });

  it('rejects a zero amount before touching anything', async () => {
    await add();
    const before = dump();
    const csv = `${header}\n12-07-2026,0,Food,,UPI,Veg,Cleared,Bank,\n`;
    await expect(call('POST', '/api/import/csv?mode=replace', csv)).rejects.toThrow('zero');
    expect(dump()).toEqual(before);
  });
});

describe('Trash', () => {
  const uses = () =>
    (db.prepare('SELECT usage_count FROM description_suggestions').get() as any)?.usage_count;

  it('counts a description once, however an entry is deleted or restored', async () => {
    await add();
    await add();
    const t = await add();
    expect(uses()).toBe(3);
    await call('DELETE', `/api/transactions/${t.id}`);
    expect(uses()).toBe(2);
    await call('POST', `/api/transactions/${t.id}/restore`);
    expect(uses()).toBe(3);
    await call('DELETE', `/api/transactions/${t.id}`);
    await call('POST', `/api/transactions/${t.id}/purge`);
    expect(uses()).toBe(2);
  });

  it('restores and purges both legs of a transfer together', async () => {
    await call('POST', '/api/transfers', { fromAccountId: a1, toAccountId: a2, amount: 5 });
    const leg = db.prepare('SELECT id FROM transactions LIMIT 1').get() as any;
    const live = () =>
      ['transactions', 'transfers'].map(
        (t) =>
          (db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE deleted_at IS NULL`).get() as any).n
      );
    await call('DELETE', `/api/transactions/${leg.id}`);
    expect(live()).toEqual([0, 0]);
    await call('POST', `/api/transactions/${leg.id}/restore`);
    expect(live()).toEqual([2, 1]);
    await call('POST', `/api/transactions/${leg.id}/purge`);
    expect(dump().transactions).toEqual([]);
    expect(dump().transfers).toEqual([]);
  });
});

describe('other write rules', () => {
  it('keeps attachment contents out of the audit log', async () => {
    const t = await add();
    const att = await call('POST', '/api/attachments', {
      transactionId: t.id,
      kind: 'image',
      url: 'data:image/png;base64,SECRETBYTES',
      fileName: 'r.png',
    });
    await call('DELETE', `/api/attachments/${att.body.id}`);
    const log = db.prepare("SELECT * FROM audit_log WHERE entity_type='attachment'").all();
    expect(log).toHaveLength(2);
    expect(JSON.stringify(log)).toContain('r.png');
    expect(JSON.stringify(log)).not.toContain('SECRETBYTES');
  });

  it('lets a refund become an expense once unlinked, but not a refunded expense income', async () => {
    const expense = await add();
    const refund = await add({ type: 'income', refundsTransactionId: expense.id });
    await expect(
      call('PUT', `/api/transactions/${expense.id}`, { type: 'income' })
    ).rejects.toThrow('has refunds');
    const r = await call('PUT', `/api/transactions/${refund.id}`, {
      type: 'expense',
      refundsTransactionId: null,
    });
    expect(r.body.refunds_transaction_id).toBeNull();
    expect((await call('PUT', `/api/transactions/${expense.id}`, { type: 'income' })).status).toBe(
      200
    );
  });

  it('explains a duplicate tag name', async () => {
    const t = await call('POST', '/api/tags', { name: 'Trip' });
    await expect(call('POST', '/api/tags', { name: 'trip' })).rejects.toThrow('already exists');
    expect((await call('PUT', `/api/tags/${t.body.id}`, { name: 'trip' })).status).toBe(200);
  });
});
