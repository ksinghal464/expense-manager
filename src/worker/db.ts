import { Env, HttpError } from './http';

export const now = () => new Date().toISOString();
export const id = () => crypto.randomUUID();

/**
 * Canonical transactions INSERT, shared by the create-transaction API and
 * the recurring-rule generators (manual "generate now" and the cron job)
 * so column order can never drift between them.
 */
export const INSERT_TX = `INSERT INTO transactions
  (id,account_id,payment_method_id,category_id,payee_id,transaction_type,amount_minor,occurred_at,
   description,note,status,refunds_transaction_id,
   parent_transaction_id,recurring_rule_id,is_split_parent,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

/**
 * Same as INSERT_TX but used only by recurring generation: relies on the
 * unique index on (recurring_rule_id, occurred_at) to make concurrent runs
 * idempotent — a duplicate occurrence is silently ignored instead of
 * erroring, so the caller must check `meta.changes` to know whether a row
 * was actually created before advancing next_due_at.
 */
export const INSERT_TX_RECURRING_IDEMPOTENT = `INSERT OR IGNORE INTO transactions
  (id,account_id,payment_method_id,category_id,payee_id,transaction_type,amount_minor,occurred_at,
   description,note,status,refunds_transaction_id,
   parent_transaction_id,recurring_rule_id,is_split_parent,created_at,updated_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`;

const MASTER = new Set([
  'accounts',
  'categories',
  'payment_methods',
  'payees',
  'tags',
  'notes',
  'attachments',
  'recurring_rules',
  'sms_mappings',
]);
const CHECKABLE = new Set([
  'accounts',
  'categories',
  'payment_methods',
  'payees',
  'tags',
  'recurring_rules',
  'transactions',
]);

type Row = Record<string, any>;

/** Audit-log INSERT as a statement, so write paths can include it in their batch. */
export function auditStmt(
  env: Env,
  entityType: string,
  entityId: string,
  action: 'create' | 'update' | 'delete' | 'restore',
  before: unknown,
  after: unknown,
  metadata?: unknown
): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO audit_log (id, occurred_at, entity_type, entity_id, action, before_json, after_json, metadata_json)
     VALUES (?,?,?,?,?,?,?,?)`
  ).bind(
    id(),
    now(),
    entityType,
    entityId,
    action,
    before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after),
    metadata == null ? null : JSON.stringify(metadata)
  );
}

export async function audit(
  env: Env,
  entityType: string,
  entityId: string,
  action: 'create' | 'update' | 'delete' | 'restore',
  before: unknown,
  after: unknown,
  metadata?: unknown
): Promise<void> {
  await auditStmt(env, entityType, entityId, action, before, after, metadata).run();
}

/** Fetch a live (non-deleted) master row. */
export async function getEntity(env: Env, table: string, entityId: string): Promise<Row | null> {
  if (!MASTER.has(table)) throw new HttpError(500, 'Invalid entity table');
  return env.DB.prepare(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL`)
    .bind(entityId)
    .first<Row>();
}

/** True if the FK target exists and is live. Null/empty -> true (nullable FK). */
export async function exists(env: Env, table: string, fk: string | null): Promise<boolean> {
  if (!fk) return true;
  if (!CHECKABLE.has(table)) throw new HttpError(500, 'Invalid reference table');
  const r = await env.DB.prepare(`SELECT 1 AS ok FROM ${table} WHERE id=? AND deleted_at IS NULL`)
    .bind(fk)
    .first<{ ok: number }>();
  return !!r;
}

/** Validate that all provided FKs point at live rows. */
export async function checkFks(
  env: Env,
  refs: Record<string, string | null>
): Promise<string | null> {
  for (const [table, fk] of Object.entries(refs)) {
    if (fk && !(await exists(env, table, fk))) return `Invalid reference to ${table} (${fk}).`;
  }
  return null;
}

/**
 * Validate that a live payment method belongs to the given account, and
 * that a live category's kind is compatible with the transaction type
 * ('both' categories are always allowed). Throws HttpError on mismatch.
 */
export async function checkTxReferences(
  env: Env,
  accountId: string,
  methodId: string | null,
  categoryId: string | null,
  type: 'expense' | 'income' | string
): Promise<void> {
  if (methodId) {
    const pm = await env.DB.prepare(
      'SELECT account_id FROM payment_methods WHERE id=? AND deleted_at IS NULL'
    )
      .bind(methodId)
      .first<Row>();
    if (pm && pm.account_id !== accountId)
      throw new HttpError(400, 'Payment method does not belong to the selected account');
  }
  if (categoryId) {
    const cat = await env.DB.prepare(
      'SELECT kind FROM categories WHERE id=? AND deleted_at IS NULL'
    )
      .bind(categoryId)
      .first<Row>();
    if (cat && cat.kind !== 'both' && cat.kind !== type)
      throw new HttpError(400, `Category is not valid for ${type} transactions`);
  }
}

/**
 * Bundle the reference checks shared by createTransaction/updateTransaction:
 * account/category/method must all point at live rows, plus the
 * belongs-to-account and kind-compatibility checks from checkTxReferences.
 * Callers are still responsible for their own "categoryId/methodId is
 * required" presence checks first (exists() treats a null FK as valid).
 */
export async function validateTxReferences(
  env: Env,
  refs: {
    accountId: string;
    methodId: string | null;
    categoryId: string | null;
    type: string;
  }
): Promise<void> {
  if (!(await exists(env, 'accounts', refs.accountId)))
    throw new HttpError(400, 'Account not found');
  if (!(await exists(env, 'categories', refs.categoryId)))
    throw new HttpError(400, 'Category not found');
  if (!(await exists(env, 'payment_methods', refs.methodId)))
    throw new HttpError(400, 'Payment method not found');
  await checkTxReferences(env, refs.accountId, refs.methodId, refs.categoryId, refs.type);
}

/** Coerce an input date (ISO or datetime-local) to a UTC ISO string. */
export function toIso(input: unknown, fallback: string = now()): string {
  const s = String(input ?? '').trim();
  if (!s) return fallback;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) throw new HttpError(400, 'Invalid date');
  return d.toISOString();
}

export function asInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** toMinor that rejects NaN. */
export function toMinorStrict(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, 'Invalid amount');
  return Math.round(n * 100);
}

export function clampInt(v: unknown, min: number, max: number, dflt: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * Run statements as one D1 batch (one network round trip, one transaction) and
 * return every statement's result in order. Above 100 statements it falls back
 * to several batches, which are then no longer atomic as a whole.
 */
export async function batchAll(env: Env, stmts: D1PreparedStatement[]): Promise<D1Result<Row>[]> {
  const out: D1Result<Row>[] = [];
  for (let i = 0; i < stmts.length; i += 100) {
    out.push(...(await env.DB.batch<Row>(stmts.slice(i, i + 100))));
  }
  return out;
}

/** D1 rejects any single string over 2 MB; stay clear of it unless one row alone is bigger. */
const JSON_CHUNK_BYTES = 1_000_000;

/** Pack rows into JSON array strings small enough to bind as one D1 parameter each. */
function jsonChunks(rows: Row[]): string[] {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur: string[] = [];
  let size = 0;
  for (const row of rows) {
    const s = JSON.stringify(row);
    const n = enc.encode(s).length + 1;
    if (cur.length && size + n > JSON_CHUNK_BYTES) {
      out.push(`[${cur.join(',')}]`);
      cur = [];
      size = 0;
    }
    cur.push(s);
    size += n;
  }
  if (cur.length) out.push(`[${cur.join(',')}]`);
  return out;
}

/**
 * Insert many rows with very few statements (each binds a JSON array), so a
 * whole import or restore fits in one all-or-nothing batch. Columns missing
 * from a row keep the table's default. `table` and `cols` must be constants.
 */
export function bulkInsertStmts(
  env: Env,
  table: string,
  cols: string[],
  rows: Row[]
): D1PreparedStatement[] {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = cols.filter((c) => row[c] !== undefined).join(',');
    const g = groups.get(key);
    if (g) g.push(row);
    else groups.set(key, [row]);
  }
  const stmts: D1PreparedStatement[] = [];
  for (const [key, group] of groups) {
    if (!key) continue;
    const present = key.split(',');
    const values = present.map((c) => `json_extract(value,'$.${c}')`).join(',');
    const slim = group.map((r) => Object.fromEntries(present.map((c) => [c, r[c]])));
    for (const chunk of jsonChunks(slim))
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO ${table} (${key}) SELECT ${values} FROM json_each(?)`
        ).bind(chunk)
      );
  }
  return stmts;
}

/**
 * Let rows arrive in any order inside one batch: foreign keys are checked when
 * the batch commits, so a refund may be written before the expense it refunds.
 */
export const deferForeignKeys = (env: Env): D1PreparedStatement =>
  env.DB.prepare('PRAGMA defer_foreign_keys = on');

/** touchSuggestionStmts for many descriptions at once (description -> times used). */
export function touchManySuggestionsStmts(
  env: Env,
  counts: Map<string, number>,
  at: string
): D1PreparedStatement[] {
  // One entry per spelling that SQLite's lower() (ASCII only) treats as the same.
  const byKey = new Map<string, { id: string; k: string; d: string; n: number }>();
  for (const [d, n] of counts) {
    const k = d.replace(/[A-Z]/g, (c) => c.toLowerCase());
    const seen = byKey.get(k);
    if (seen) seen.n += n;
    else byKey.set(k, { id: id(), k, d, n });
  }
  return jsonChunks([...byKey.values()]).flatMap((chunk) => [
    env.DB.prepare(
      `UPDATE description_suggestions SET usage_count=usage_count+j.n, last_used_at=?, updated_at=?
       FROM (SELECT json_extract(value,'$.k') AS k, json_extract(value,'$.n') AS n FROM json_each(?)) j
       WHERE lower(description_suggestions.description)=j.k`
    ).bind(at, at, chunk),
    env.DB.prepare(
      `INSERT INTO description_suggestions (id,description,usage_count,last_used_at,created_at,updated_at)
       SELECT json_extract(value,'$.id'), json_extract(value,'$.d'), json_extract(value,'$.n'), ?, ?, ?
       FROM json_each(?)
       WHERE json_extract(value,'$.k') NOT IN (SELECT lower(description) FROM description_suggestions)`
    ).bind(at, at, at, chunk),
  ]);
}

// The first suggestion row matching a description case-insensitively.
const SUGGESTION_MATCH =
  'id=(SELECT id FROM description_suggestions WHERE lower(description)=lower(?) LIMIT 1)';

/**
 * Statements feeding the description autocomplete list: bump the usage count of
 * an existing (case-insensitive) match, or add a new suggestion.
 */
export function touchSuggestionStmts(
  env: Env,
  description: string,
  at: string,
  count = 1
): D1PreparedStatement[] {
  if (!description) return [];
  return [
    env.DB.prepare(
      `UPDATE description_suggestions SET usage_count=usage_count+?, last_used_at=?, updated_at=?
       WHERE ${SUGGESTION_MATCH}`
    ).bind(count, at, at, description),
    env.DB.prepare(
      `INSERT INTO description_suggestions (id,description,usage_count,last_used_at,created_at,updated_at)
       SELECT ?,?,?,?,?,? WHERE NOT EXISTS
         (SELECT 1 FROM description_suggestions WHERE lower(description)=lower(?))`
    ).bind(id(), description, count, at, at, at, description),
  ];
}

/**
 * The reverse, for when a transaction stops using a description (edited away
 * from it or deleted): lower the count, and drop the suggestion once unused.
 */
export function untouchSuggestionStmts(
  env: Env,
  description: string,
  at: string,
  count = 1
): D1PreparedStatement[] {
  if (!description) return [];
  return [
    env.DB.prepare(
      `UPDATE description_suggestions SET usage_count=usage_count-?, updated_at=? WHERE ${SUGGESTION_MATCH}`
    ).bind(count, at, description),
    env.DB.prepare(
      `DELETE FROM description_suggestions WHERE ${SUGGESTION_MATCH} AND usage_count<=0`
    ).bind(description),
  ];
}
