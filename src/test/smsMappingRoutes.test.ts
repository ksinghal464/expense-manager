import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { route } from '../worker/routes';
import type { Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';

// Screenshot-import mapping rules: CRUD, validation, bootstrap, and that
// backups and CSV "replace" imports still work with rules present.
let db: DatabaseSync;
let env: Env;
const at = '2026-10-01T00:00:00.000Z';

beforeEach(() => {
  ({ db, env } = sqliteEnv());
  const ins = (sql: string, ...v: unknown[]) => db.prepare(sql).run(...(v as any[]));
  db.exec(
    'DELETE FROM payment_methods; DELETE FROM accounts; DELETE FROM categories; DELETE FROM payees; DELETE FROM tags;'
  );
  ins(
    "INSERT INTO accounts (id,name,opening_balance_at,created_at,updated_at) VALUES ('A1','Card',?,?,?)",
    at,
    at,
    at
  );
  ins(
    "INSERT INTO accounts (id,name,opening_balance_at,created_at,updated_at) VALUES ('A2','Bank',?,?,?)",
    at,
    at,
    at
  );
  ins(
    "INSERT INTO payment_methods (id,account_id,name,created_at,updated_at) VALUES ('M1','A1','Kiwi Yes',?,?)",
    at,
    at
  );
  ins(
    "INSERT INTO payment_methods (id,account_id,name,created_at,updated_at,deleted_at) VALUES ('Mdead','A1','Old',?,?,?)",
    at,
    at,
    at
  );
  ins(
    "INSERT INTO categories (id,name,kind,created_at,updated_at) VALUES ('C1','Food','expense',?,?)",
    at,
    at
  );
});

afterEach(() => db.close());

async function call(method: string, path: string, body?: unknown) {
  const url = new URL(path, 'https://example.test');
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  try {
    const res = await route(new Request(url, init), url, env);
    return { status: res.status, body: (await res.json()) as any };
  } catch (e: any) {
    return { status: e.status ?? 500, body: { error: e.message } };
  }
}

const audits = (id: string) =>
  db.prepare('SELECT action FROM audit_log WHERE entity_id=? ORDER BY rowid').all(id) as any[];

describe('sms mappings', () => {
  it('creates, lists, updates and soft-deletes a rule with audit entries', async () => {
    const c = await call('POST', '/api/sms-mappings', {
      matchText: '  YES   BANK ',
      last4: '7846',
      methodId: 'M1',
    });
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({
      match_text: 'YES BANK',
      last4: '7846',
      payment_method_id: 'M1',
      account_id: null,
    });
    const boot = await call('GET', '/api/bootstrap');
    expect(boot.body.smsMappings.map((m: any) => m.id)).toEqual([c.body.id]);

    const u = await call('PUT', `/api/sms-mappings/${c.body.id}`, {
      methodId: null,
      accountId: 'A2',
    });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ payment_method_id: null, account_id: 'A2', last4: '7846' });

    expect((await call('DELETE', `/api/sms-mappings/${c.body.id}`)).status).toBe(200);
    expect((await call('GET', '/api/sms-mappings')).body).toEqual([]);
    expect((await call('GET', '/api/bootstrap')).body.smsMappings).toEqual([]);
    expect(audits(c.body.id).map((a) => a.action)).toEqual(['create', 'update', 'delete']);
  });

  it('rejects invalid rules without writing', async () => {
    const bad = [
      { last4: '7846' }, // no target
      { last4: '7846', methodId: 'M1', accountId: 'A1' }, // two targets
      { methodId: 'M1' }, // nothing to match
      { last4: '78a6', methodId: 'M1' },
      { last4: '7846', methodId: 'Mdead' },
      { last4: '7846', accountId: 'nope' },
    ];
    for (const b of bad) expect((await call('POST', '/api/sms-mappings', b)).status).toBe(400);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sms_mappings').get()).toEqual({ n: 0 });
  });

  it('survives a backup round trip, skipping rules whose target is gone', async () => {
    await call('POST', '/api/sms-mappings', {
      matchText: 'YES BANK',
      last4: '7846',
      methodId: 'M1',
    });
    await call('POST', '/api/sms-mappings', { last4: '1234', accountId: 'A2' });
    // A rule pointing at a method deleted later must not break restore.
    const doomed = await call('POST', '/api/payment-methods', { name: 'Tmp', accountId: 'A1' });
    await call('POST', '/api/sms-mappings', { last4: '9999', methodId: doomed.body.id });
    await call('DELETE', `/api/payment-methods/${doomed.body.id}`);

    const backup = (await call('GET', '/api/export/json')).body;
    expect(backup.data.sms_mappings).toHaveLength(2);
    const r = await call('POST', '/api/import/backup', backup);
    expect(r.status).toBe(200);
    const rows = db
      .prepare('SELECT match_text, last4 FROM sms_mappings ORDER BY last4')
      .all()
      .map((x: any) => ({ ...x }));
    expect(rows).toEqual([
      { match_text: '', last4: '1234' },
      { match_text: 'YES BANK', last4: '7846' },
    ]);
  });

  it('still restores an older backup that has no rules', async () => {
    await call('POST', '/api/sms-mappings', { last4: '7846', methodId: 'M1' });
    const backup = (await call('GET', '/api/export/json')).body;
    delete backup.data.sms_mappings;
    expect((await call('POST', '/api/import/backup', backup)).status).toBe(200);
  });

  it('lets a CSV "replace" import clear data that rules point at', async () => {
    await call('POST', '/api/sms-mappings', { last4: '7846', methodId: 'M1' });
    const csv = 'Date,Amount,Category,Account\n24-11-2026,100,Food,Card\n';
    const r = await call('POST', '/api/import/csv?mode=replace', { csv });
    expect(r.status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sms_mappings').get()).toEqual({ n: 0 });
  });
});
