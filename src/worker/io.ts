import { Env, HttpError } from './http';
import {
  auditStmt,
  bulkInsertStmts,
  deferForeignKeys,
  id,
  now,
  touchManySuggestionsStmts,
} from './db';
import { parseImportCsv, normalizeRows, groupRows, csvEscape, NormImportRow } from '../shared/csv';
import { toISTDate, parseImportDate } from '../shared/period';
import type { ImportSummary } from '../shared/types';

type Row = Record<string, any>;

function kindForTop(name: string): 'expense' | 'income' | 'both' {
  const n = name.trim().toLowerCase();
  if (n === 'income') return 'income';
  if (n === 'uncategorized') return 'both';
  return 'expense';
}

/**
 * Import a CSV (the legacy app's format, or this app's own export). "replace" hard-clears existing data first; "append"
 * reuses existing master data and only adds new transactions.
 */
export async function importCsv(
  env: Env,
  text: string,
  mode: 'append' | 'replace' = 'append'
): Promise<ImportSummary> {
  const { rows, errors } = parseImportCsv(text);
  if (rows.length === 0)
    throw new HttpError(400, errors[0]?.message || 'No data rows found in CSV.');

  const norm = normalizeRows(rows);

  // Validate every row fully before touching the database — this is the
  // only way to be sure "replace" mode's destructive DELETEs never run
  // against a CSV that would fail partway through, which previously could
  // leave the database empty.
  const hardErrors: string[] = [];
  for (const r of norm) {
    if (!r.date.trim() || !parseImportDate(r.date)) {
      hardErrors.push(`Line ${r.line}: invalid or missing date "${r.date}".`);
    }
    if (!(r.amount_minor > 0)) {
      hardErrors.push(`Line ${r.line}: invalid, zero or missing amount "${r.amount}".`);
    }
    if (!r.account.trim()) {
      hardErrors.push(`Line ${r.line}: account is required.`);
    }
  }
  if (hardErrors.length) {
    throw new HttpError(
      400,
      `Import aborted, no data was changed. ${hardErrors.length} row(s) failed validation: ${hardErrors.slice(0, 5).join(' ')}${hardErrors.length > 5 ? ' …' : ''}`
    );
  }

  // Everything below only collects rows; they are written in one batch at the
  // end, so a failed import (also in "replace" mode) leaves the data as it was.
  const at = now();
  const summary: ImportSummary = {
    inserted: 0,
    accounts: 0,
    categories: 0,
    payees: 0,
    methods: 0,
    errors: [],
  };
  const fresh: Record<'accounts' | 'payment_methods' | 'categories' | 'payees' | 'tags', Row[]> = {
    accounts: [],
    payment_methods: [],
    categories: [],
    payees: [],
    tags: [],
  };
  const stamp = { created_at: at, updated_at: at };

  // Existing master data by name (none in "replace" mode); the first match wins.
  const acc = new Map<string, string>();
  const pm = new Map<string, string>();
  const cat = new Map<string, string>();
  const pay = new Map<string, string>();
  const tag = new Map<string, string>();
  const lower = (s: string) => s.trim().toLowerCase();
  if (mode === 'append') {
    const live = (cols: string, table: string) =>
      env.DB.prepare(`SELECT ${cols} FROM ${table} WHERE deleted_at IS NULL`);
    const [a, m, c, p, t] = await env.DB.batch<Row>([
      live('id,name', 'accounts'),
      live('id,name,account_id', 'payment_methods'),
      live('id,name,parent_id', 'categories'),
      live('id,name', 'payees'),
      live('id,name', 'tags'),
    ]);
    const index = (map: Map<string, string>, rows: Row[], key: (r: Row) => string) => {
      for (const r of rows) if (!map.has(key(r))) map.set(key(r), r.id);
    };
    index(acc, a.results, (r) => lower(r.name));
    index(pm, m.results, (r) => `${r.account_id}|${lower(r.name)}`);
    index(cat, c.results, (r) => `${r.parent_id || ''}|${lower(r.name)}`);
    index(pay, p.results, (r) => lower(r.name));
    index(tag, t.results, (r) => lower(r.name));
  }

  const ensure = (
    map: Map<string, string>,
    key: string,
    table: keyof typeof fresh,
    row: Row
  ): string => {
    let found = map.get(key);
    if (!found) {
      found = id();
      map.set(key, found);
      fresh[table].push({ id: found, ...row, ...stamp });
    }
    return found;
  };
  const ensureAccount = (name: string): string =>
    ensure(acc, lower(name), 'accounts', {
      name: name.trim(),
      currency: 'INR',
      opening_balance_minor: 0,
      opening_balance_at: at,
      is_active: 1,
    });
  const ensureMethod = (accountId: string, name: string): string | null =>
    name.trim()
      ? ensure(pm, `${accountId}|${lower(name)}`, 'payment_methods', {
          account_id: accountId,
          name: name.trim(),
          is_active: 1,
        })
      : null;
  const ensureCategory = (topName: string, subName: string): string => {
    const top = topName.trim() || 'Uncategorized';
    const topId = ensure(cat, `|${lower(top)}`, 'categories', {
      name: top,
      parent_id: null,
      kind: kindForTop(top),
      sort_order: 0,
      is_active: 1,
    });
    if (!subName.trim()) return topId;
    return ensure(cat, `${topId}|${lower(subName)}`, 'categories', {
      name: subName.trim(),
      parent_id: topId,
      kind: kindForTop(top) === 'income' ? 'income' : 'expense',
      sort_order: 0,
      is_active: 1,
    });
  };
  const ensurePayee = (name: string): string | null =>
    name.trim()
      ? ensure(pay, lower(name), 'payees', { name: name.trim(), address: '', is_active: 1 })
      : null;
  const ensureTag = (name: string): string | null =>
    name.trim() ? ensure(tag, lower(name), 'tags', { name: name.trim() }) : null;

  // ---- build per-row context (collects new master data) ----
  interface Ctx {
    accountId: string;
    methodId: string | null;
    categoryId: string | null;
    payeeId: string | null;
    tagIds: string[];
  }
  const ctxs: Ctx[] = new Array(norm.length);
  for (let i = 0; i < norm.length; i++) {
    const n = norm[i];
    const accountId = ensureAccount(n.account);
    const methodId = ensureMethod(accountId, n.payment_method);
    const categoryId = ensureCategory(n.category, n.subcategory);
    const payeeId = ensurePayee(n.payee);
    const tagIds: string[] = [];
    for (const t of n.tag.split(',')) {
      const tid = ensureTag(t);
      if (tid) tagIds.push(tid);
    }
    ctxs[i] = { accountId, methodId, categoryId, payeeId, tagIds };
  }

  // ---- build transaction inserts ----
  interface TxIn {
    id: string;
    ctx: Ctx;
    row: NormImportRow;
    refundsTxId: string | null;
    isSplitParent: number;
    splits?: { id: string; categoryId: string | null; amount: number; description: string }[];
    amountMinor: number;
    type: 'expense' | 'income';
  }
  const txs: TxIn[] = [];
  const groups = groupRows(norm);
  const idxByRow = new Map<NormImportRow, number>();
  norm.forEach((n, i) => idxByRow.set(n, i));

  const mk = (row: NormImportRow, overrides: Partial<TxIn> = {}): TxIn => {
    const ctx = ctxs[idxByRow.get(row)!];
    return {
      id: id(),
      ctx,
      row,
      amountMinor: row.amount_minor,
      type: row.type,
      refundsTxId: null,
      isSplitParent: 0,
      ...overrides,
    };
  };

  for (const g of groups) {
    const negatives = g.rows.filter((r) => r.type === 'expense');
    const positives = g.rows.filter((r) => r.type === 'income');
    if (g.group == null) {
      txs.push(mk(g.rows[0]));
    } else if (negatives.length >= 1 && positives.length >= 1) {
      // original expense + refund(s)
      const parentRow = negatives.reduce((a, b) => (a.amount_minor >= b.amount_minor ? a : b));
      const parent = mk(parentRow, { id: id() });
      txs.push(parent);
      for (const pos of positives) txs.push(mk(pos, { refundsTxId: parent.id }));
      for (const extra of negatives.filter((r) => r !== parentRow)) txs.push(mk(extra));
    } else if (negatives.length >= 1 && positives.length === 0) {
      // bill split -> one split parent + children
      const first = negatives[0];
      const total = negatives.reduce((s, r) => s + r.amount_minor, 0);
      const ctx = ctxs[idxByRow.get(first)!];
      const splits = negatives.map((r) => ({
        id: id(),
        categoryId: ctxs[idxByRow.get(r)!].categoryId,
        amount: r.amount_minor,
        description: r.description,
      }));
      txs.push({
        id: id(),
        ctx,
        row: first,
        amountMinor: total,
        type: 'expense',
        refundsTxId: null,
        isSplitParent: 1,
        splits,
      });
    } else {
      for (const p of positives) txs.push(mk(p));
    }
  }

  // ---- write everything as one batch ----
  const txRows: Row[] = [];
  const splitRows: Row[] = [];
  const tagRows: Row[] = [];
  const descCounts = new Map<string, number>();
  for (const t of txs) {
    const r = t.row;
    const description = r.description.trim();
    if (description) descCounts.set(description, (descCounts.get(description) || 0) + 1);
    txRows.push({
      id: t.id,
      account_id: t.ctx.accountId,
      payment_method_id: t.ctx.methodId,
      category_id: t.ctx.categoryId,
      payee_id: t.ctx.payeeId,
      transaction_type: t.type,
      amount_minor: t.amountMinor,
      occurred_at: parseImportDate(r.date) || at,
      description: r.description,
      note: '',
      status: r.status.trim().toLowerCase() === 'uncleared' ? 'uncleared' : 'cleared',
      refunds_transaction_id: t.refundsTxId,
      is_split_parent: t.isSplitParent,
      ...stamp,
    });
    for (const tid of t.ctx.tagIds) tagRows.push({ transaction_id: t.id, tag_id: tid });
    for (const s of t.splits || [])
      splitRows.push({
        id: s.id,
        transaction_id: t.id,
        category_id: s.categoryId,
        amount_minor: s.amount,
        description: s.description,
        note: '',
        ...stamp,
      });
  }
  summary.inserted = txRows.length;
  summary.accounts = fresh.accounts.length;
  summary.methods = fresh.payment_methods.length;
  summary.categories = fresh.categories.length;
  summary.payees = fresh.payees.length;

  const insert = (table: string, rows: Row[]) =>
    bulkInsertStmts(env, table, rows.length ? Object.keys(rows[0]) : [], rows);
  await env.DB.batch([
    deferForeignKeys(env),
    ...(mode === 'replace' ? ['audit_log', ...CLEAR_ORDER] : []).map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`)
    ),
    ...insert('accounts', fresh.accounts),
    ...insert('payment_methods', fresh.payment_methods),
    ...insert('categories', fresh.categories),
    ...insert('payees', fresh.payees),
    ...insert('tags', fresh.tags),
    ...insert('transactions', txRows),
    ...insert('transaction_splits', splitRows),
    ...insert('transaction_tags', tagRows),
    ...touchManySuggestionsStmts(env, descCounts, at),
    auditStmt(
      env,
      'import',
      'csv',
      'create',
      null,
      { mode, rows: norm.length, inserted: txRows.length },
      { mode, errors }
    ),
  ]);
  return summary;
}

/** Export transactions as a clean, re-importable CSV. */
export async function exportCsv(
  env: Env,
  opts: { type?: string; from?: string; to?: string } = {}
): Promise<string> {
  const clauses = ['t.deleted_at IS NULL'];
  const params: unknown[] = [];
  if (opts.type === 'income' || opts.type === 'expense') {
    clauses.push('t.transaction_type=?');
    params.push(opts.type);
  }
  if (opts.from) {
    clauses.push('t.occurred_at >= ?');
    params.push(opts.from);
  }
  if (opts.to) {
    // [from, to) — consistent with the dashboard/Activity date-range convention.
    clauses.push('t.occurred_at < ?');
    params.push(opts.to);
  }
  const rows = await env.DB.prepare(
    `SELECT t.*, c.name AS category_name, cp.name AS parent_category_name, p.name AS payee_name,
            pm.name AS method_name, a.name AS account_name,
            (SELECT group_concat(tg.name, ', ') FROM transaction_tags tt JOIN tags tg ON tg.id=tt.tag_id
              WHERE tt.transaction_id=t.id) AS tags
     FROM transactions t
     LEFT JOIN accounts a ON a.id=t.account_id
     LEFT JOIN categories c ON c.id=t.category_id
     LEFT JOIN categories cp ON cp.id=c.parent_id
     LEFT JOIN payees p ON p.id=t.payee_id
     LEFT JOIN payment_methods pm ON pm.id=t.payment_method_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY t.occurred_at DESC, t.created_at DESC`
  )
    .bind(...params)
    .all<Row>();

  const header = [
    'Date',
    'Amount',
    'Category',
    'Subcategory',
    'Payment Method',
    'Description',
    'Payee/Payer',
    'Status',
    'Account',
    'Tag',
    'Type',
  ];
  const lines = [header.join(',')];
  for (const r of rows.results) {
    const amount = (r.transaction_type === 'expense' ? -r.amount_minor : r.amount_minor) / 100;
    const amountStr = Number.isInteger(amount) ? String(amount) : amount.toFixed(2);
    const cat = r.parent_category_name || r.category_name || '';
    const sub = r.parent_category_name ? r.category_name || '' : '';
    const line = [
      toISTDate(r.occurred_at),
      amountStr,
      cat,
      sub,
      r.method_name || '',
      r.description || '',
      r.payee_name || '',
      r.status,
      r.account_name || '',
      r.tags || '',
      r.transaction_type,
    ]
      .map(csvEscape)
      .join(',');
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Full JSON backup. Deleted master data and everything in Trash is included
 * (still marked deleted), because live entries keep pointing at it: without it
 * a backup taken after deleting, say, a used category could not be restored.
 */
export async function exportJson(env: Env) {
  const all = (table: string) => env.DB.prepare(`SELECT * FROM ${table}`);
  const live = (table: string) => env.DB.prepare(`SELECT * FROM ${table} WHERE deleted_at IS NULL`);
  // One batch is one transaction, so every table is read at the same moment.
  const [
    accounts,
    categories,
    payment_methods,
    payees,
    tags,
    transfers,
    recurring_rules,
    transactions,
    transaction_splits,
    transaction_tags,
    notes,
    attachments,
    description_suggestions,
    sms_mappings,
  ] = (
    await env.DB.batch<Row>([
      all('accounts'),
      all('categories'),
      all('payment_methods'),
      all('payees'),
      all('tags'),
      all('transfers'),
      all('recurring_rules'),
      all('transactions'),
      live('transaction_splits'),
      env.DB.prepare('SELECT transaction_id, tag_id FROM transaction_tags'),
      live('notes'),
      live('attachments'),
      all('description_suggestions'),
      // Rules whose method/account was deleted never match again, so leave them out.
      env.DB.prepare(`SELECT * FROM sms_mappings m WHERE m.deleted_at IS NULL
       AND (m.payment_method_id IS NULL OR m.payment_method_id IN
         (SELECT id FROM payment_methods WHERE deleted_at IS NULL))
       AND (m.account_id IS NULL OR m.account_id IN
         (SELECT id FROM accounts WHERE deleted_at IS NULL))`),
    ])
  ).map((r) => r.results);
  return {
    schema: 'expense-manager/1',
    exportedAt: now(),
    // Keyed by actual table name (matching RESTORE_ORDER below) so a backup
    // this app produced can always be restored by this app — a previous
    // version used different key names here (e.g. "paymentMethods",
    // "splits", "recurring", "transactionTags") which restoreBackup's
    // table-name lookups silently ignored, dropping those tables on restore.
    //
    // Deliberately NOT included: `settings` (OAuth tokens, Drive file id,
    // backup timestamps/state) and `audit_log` (append-only change history)
    // — neither should be overwritten by restoring a data backup.
    data: {
      accounts,
      categories,
      payment_methods,
      payees,
      tags,
      transfers,
      recurring_rules,
      transactions,
      transaction_splits,
      transaction_tags,
      notes,
      attachments,
      description_suggestions,
      sms_mappings,
    },
  };
}

const RESTORE_ORDER: [string, string[]][] = [
  [
    'accounts',
    [
      'id',
      'name',
      'currency',
      'opening_balance_minor',
      'opening_balance_at',
      'is_active',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'categories',
    [
      'id',
      'name',
      'parent_id',
      'kind',
      'sort_order',
      'is_active',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'payment_methods',
    ['id', 'account_id', 'name', 'is_active', 'created_at', 'updated_at', 'deleted_at'],
  ],
  ['payees', ['id', 'name', 'address', 'is_active', 'created_at', 'updated_at', 'deleted_at']],
  [
    'sms_mappings',
    [
      'id',
      'match_text',
      'last4',
      'payment_method_id',
      'account_id',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  ['tags', ['id', 'name', 'created_at', 'updated_at', 'deleted_at']],
  [
    'transfers',
    [
      'id',
      'from_account_id',
      'to_account_id',
      'amount_minor',
      'occurred_at',
      'description',
      'note',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'recurring_rules',
    [
      'id',
      'name',
      'transaction_type',
      'account_id',
      'payment_method_id',
      'category_id',
      'payee_id',
      'amount_minor',
      'description',
      'note',
      'frequency',
      'interval_value',
      'no_of_payments',
      'next_due_at',
      'is_active',
      'last_generated_at',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'transactions',
    [
      'id',
      'account_id',
      'payment_method_id',
      'category_id',
      'payee_id',
      'transaction_type',
      'amount_minor',
      'occurred_at',
      'description',
      'note',
      'status',
      'refunds_transaction_id',
      'parent_transaction_id',
      'recurring_rule_id',
      'transfer_id',
      'is_split_parent',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'transaction_splits',
    [
      'id',
      'transaction_id',
      'category_id',
      'amount_minor',
      'description',
      'note',
      'occurred_at',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  ['transaction_tags', ['transaction_id', 'tag_id']],
  [
    'notes',
    [
      'id',
      'transaction_id',
      'title',
      'content',
      'reminder_at',
      'is_done',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'attachments',
    [
      'id',
      'transaction_id',
      'provider',
      'external_file_id',
      'file_name',
      'mime_type',
      'size_bytes',
      'created_at',
      'updated_at',
      'deleted_at',
    ],
  ],
  [
    'description_suggestions',
    ['id', 'description', 'usage_count', 'last_used_at', 'created_at', 'updated_at'],
  ],
];

/** Data tables, children before parents. */
const CLEAR_ORDER = RESTORE_ORDER.map(([t]) => t).reverse();

/** Columns that must be present and non-null on every row of a table, mirroring the NOT NULL columns in migrations/0001_initial.sql (as evolved by later migrations). */
const REQUIRED_COLS: Record<string, string[]> = {
  accounts: ['id', 'name', 'currency', 'opening_balance_minor', 'opening_balance_at'],
  categories: ['id', 'name', 'kind'],
  payment_methods: ['id', 'account_id', 'name'],
  payees: ['id', 'name'],
  tags: ['id', 'name'],
  transfers: ['id', 'from_account_id', 'to_account_id', 'amount_minor', 'occurred_at'],
  recurring_rules: [
    'id',
    'name',
    'transaction_type',
    'account_id',
    'amount_minor',
    'frequency',
    'interval_value',
    'next_due_at',
  ],
  transactions: ['id', 'account_id', 'transaction_type', 'amount_minor', 'occurred_at'],
  transaction_splits: ['id', 'transaction_id', 'amount_minor'],
  transaction_tags: ['transaction_id', 'tag_id'],
  notes: ['id'],
  attachments: ['id', 'transaction_id', 'provider', 'external_file_id', 'file_name', 'mime_type'],
  description_suggestions: ['id', 'description', 'usage_count', 'last_used_at'],
  sms_mappings: ['id', 'created_at', 'updated_at'],
};

/** FK columns that, when present, must reference a row id present elsewhere in the same backup payload. */
const FK_CHECKS: Record<string, [column: string, targetTable: string][]> = {
  categories: [['parent_id', 'categories']],
  payment_methods: [['account_id', 'accounts']],
  sms_mappings: [
    ['payment_method_id', 'payment_methods'],
    ['account_id', 'accounts'],
  ],
  transfers: [
    ['from_account_id', 'accounts'],
    ['to_account_id', 'accounts'],
  ],
  recurring_rules: [
    ['account_id', 'accounts'],
    ['payment_method_id', 'payment_methods'],
    ['category_id', 'categories'],
    ['payee_id', 'payees'],
  ],
  transactions: [
    ['account_id', 'accounts'],
    ['payment_method_id', 'payment_methods'],
    ['category_id', 'categories'],
    ['payee_id', 'payees'],
    ['recurring_rule_id', 'recurring_rules'],
    ['refunds_transaction_id', 'transactions'],
    ['parent_transaction_id', 'transactions'],
    ['transfer_id', 'transfers'],
  ],
  transaction_splits: [
    ['transaction_id', 'transactions'],
    ['category_id', 'categories'],
  ],
  transaction_tags: [
    ['transaction_id', 'transactions'],
    ['tag_id', 'tags'],
  ],
  notes: [['transaction_id', 'transactions']],
  attachments: [['transaction_id', 'transactions']],
};

/**
 * Validate the entire backup payload — required columns, non-null values,
 * and every foreign key resolvable within the same payload — before any
 * destructive operation runs. Throws with a description of the first
 * problem found; never mutates the database.
 */
function validateBackupData(data: Row): void {
  if (!data || typeof data !== 'object') throw new HttpError(400, 'Invalid backup: missing data.');
  const idsByTable: Record<string, Set<string>> = {};
  for (const [table, cols] of RESTORE_ORDER) {
    const rows: unknown = data[table];
    if (rows === undefined) continue; // omitted table is allowed (treated as empty)
    if (!Array.isArray(rows))
      throw new HttpError(400, `Invalid backup: "${table}" must be an array.`);
    const required = REQUIRED_COLS[table] || [];
    const ids = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!row || typeof row !== 'object')
        throw new HttpError(400, `Invalid backup: ${table}[${i}] is not an object.`);
      for (const col of required) {
        if (row[col] === undefined || row[col] === null || row[col] === '') {
          throw new HttpError(400, `Invalid backup: ${table}[${i}] is missing "${col}".`);
        }
      }
      if (typeof row.id === 'string') ids.add(row.id);
      // basic type sanity for known numeric columns
      for (const numCol of ['amount_minor', 'opening_balance_minor', 'interval_value']) {
        if (row[numCol] !== undefined && row[numCol] !== null && !Number.isFinite(row[numCol])) {
          throw new HttpError(400, `Invalid backup: ${table}[${i}].${numCol} is not a number.`);
        }
      }
    }
    idsByTable[table] = ids;
  }
  for (const [table, checks] of Object.entries(FK_CHECKS)) {
    const rows: unknown[] = Array.isArray(data[table]) ? data[table] : [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] as Row;
      for (const [col, targetTable] of checks) {
        const fk = row[col];
        if (fk === undefined || fk === null) continue;
        const ids = idsByTable[targetTable];
        if (!ids || !ids.has(fk)) {
          throw new HttpError(
            400,
            `Invalid backup: ${table}[${i}].${col} references missing ${targetTable} "${fk}".`
          );
        }
      }
    }
  }
}

/** Rows that mean nothing without the row they point at. */
const DROP_WITHOUT: Record<string, string[]> = {
  transaction_splits: ['transaction_id'],
  transaction_tags: ['transaction_id', 'tag_id'],
  notes: ['transaction_id'],
  attachments: ['transaction_id'],
  sms_mappings: ['payment_method_id', 'account_id'],
};

/**
 * Backups made by earlier versions left out deleted accounts, categories,
 * payment methods and payees, and entries in Trash, while keeping rows that
 * point at them. Make such a backup restorable: add a stand-in (already marked
 * deleted) for a missing master row, so entries stay grouped as before; drop
 * leftovers of entries that aren't in the file; clear any other dead link.
 * Returns a repaired copy and how many rows were touched.
 */
function repairBackup(data: Row): { data: Row; repaired: number } {
  if (!data || typeof data !== 'object') return { data, repaired: 0 };
  const out: Row = { ...data };
  for (const [table] of RESTORE_ORDER)
    if (Array.isArray(data[table])) out[table] = [...data[table]];
  const list = (t: string): Row[] => (Array.isArray(out[t]) ? out[t] : (out[t] = []));
  const isRow = (r: unknown): r is Row => !!r && typeof r === 'object';
  const ids: Record<string, Set<string>> = {};
  for (const [table] of RESTORE_ORDER)
    ids[table] = new Set(
      list(table)
        .filter(isRow)
        .map((r) => r.id)
    );
  const at = now();
  let repaired = 0;

  const standIn = (target: string, missing: string, from: Row): boolean => {
    const base = { id: missing, is_active: 1, created_at: at, updated_at: at, deleted_at: at };
    if (target === 'accounts')
      list(target).push({
        ...base,
        name: 'Deleted account',
        currency: 'INR',
        opening_balance_minor: 0,
        opening_balance_at: at,
      });
    else if (target === 'categories')
      list(target).push({ ...base, name: 'Deleted category', parent_id: null, kind: 'both' });
    else if (target === 'payment_methods' && from.account_id)
      list(target).push({
        ...base,
        name: 'Deleted payment method',
        account_id: from.account_id,
      });
    else if (target === 'payees') list(target).push({ ...base, name: 'Deleted payee' });
    else return false;
    ids[target].add(missing);
    return true;
  };

  // Payment methods go last: stand-ins for them may need a stand-in account.
  const tables = Object.keys(FK_CHECKS).filter((t) => t !== 'payment_methods');
  for (const table of [...tables, 'payment_methods']) {
    const rows = list(table);
    const count = rows.length;
    const kept = rows.flatMap((row) => {
      if (!isRow(row)) return [row];
      let fixed = row;
      for (const [col, target] of FK_CHECKS[table]) {
        const fk = fixed[col];
        if (fk === undefined || fk === null || ids[target].has(fk)) continue;
        repaired++;
        if (DROP_WITHOUT[table]?.includes(col)) return [];
        if (!standIn(target, String(fk), fixed)) fixed = { ...fixed, [col]: null };
      }
      return [fixed];
    });
    // A missing parent category adds its stand-in to this very table.
    out[table] = [...kept, ...rows.slice(count)];
  }
  return { data: out, repaired };
}

/**
 * Full replace-restore from a backup JSON (must match schema
 * "expense-manager/1"). The clearing and every insert run as one batch, so the
 * restore either completes or leaves the current data exactly as it was.
 */
export async function restoreBackup(
  env: Env,
  backup: any
): Promise<{ restored: number; repaired: number }> {
  if (!backup || backup.schema !== 'expense-manager/1' || !backup.data) {
    throw new HttpError(
      400,
      'Invalid backup: expected schema "expense-manager/1" with a data payload.'
    );
  }
  const { data, repaired } = repairBackup(backup.data);
  validateBackupData(data);

  let restored = 0;
  const inserts: D1PreparedStatement[] = [];
  for (const [table, cols] of RESTORE_ORDER) {
    const rows: Row[] = Array.isArray(data[table]) ? data[table] : [];
    restored += rows.length;
    // Rows that others in the same table point at first (cheaper to check).
    const links = (r: Row) =>
      r.refunds_transaction_id || r.parent_transaction_id || r.parent_id ? 1 : 0;
    inserts.push(
      ...bulkInsertStmts(
        env,
        table,
        cols,
        [...rows].sort((a, b) => links(a) - links(b))
      )
    );
  }
  await env.DB.batch([
    deferForeignKeys(env),
    ...CLEAR_ORDER.map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
    ...inserts,
    auditStmt(env, 'import', 'backup', 'create', null, { restored, repaired }),
  ]);
  return { restored, repaired };
}
