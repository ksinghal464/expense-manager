import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { advanceDue, runRecurring } from '../worker/recurring';
import { route } from '../worker/routes';
import type { Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';

describe('advanceDue', () => {
  it('advances daily by N days', () => {
    expect(advanceDue('2026-01-01T00:00:00.000Z', 'daily', 3)).toBe(
      new Date('2026-01-04T00:00:00.000Z').toISOString()
    );
  });
  it('advances weekly by N weeks', () => {
    expect(advanceDue('2026-01-01T00:00:00.000Z', 'weekly', 2)).toBe(
      new Date('2026-01-15T00:00:00.000Z').toISOString()
    );
  });
  it('advances monthly across a year boundary', () => {
    expect(advanceDue('2026-12-15T00:00:00.000Z', 'monthly', 2)).toBe(
      new Date('2027-02-15T00:00:00.000Z').toISOString()
    );
  });
  it('advances yearly', () => {
    expect(advanceDue('2026-02-28T00:00:00.000Z', 'yearly', 1)).toBe(
      new Date('2027-02-28T00:00:00.000Z').toISOString()
    );
  });
  it('throws on an invalid due date', () => {
    expect(() => advanceDue('not-a-date', 'daily', 1)).toThrow();
  });
});

describe('advanceDue on the IST calendar', () => {
  const run = (iso: string, freq: string, times: number) => {
    const out: string[] = [];
    let last: string | null = null;
    for (let i = 0; i < times; i++) {
      const next: string = advanceDue(iso, freq, 1, last);
      last = iso;
      iso = next;
      out.push(iso.slice(0, 10));
    }
    return out;
  };
  it('uses the last day of short months, then returns to the original day', () => {
    expect(run('2026-01-31T06:00:00.000Z', 'monthly', 5)).toEqual([
      '2026-02-28',
      '2026-03-31',
      '2026-04-30',
      '2026-05-31',
      '2026-06-30',
    ]);
    expect(run('2026-01-29T06:00:00.000Z', 'monthly', 3)).toEqual([
      '2026-02-28',
      '2026-03-29',
      '2026-04-29',
    ]);
  });
  it('keeps the 1st for a rule due just after midnight in India', () => {
    // 1 Mar 00:30 IST -> 1 Apr 00:30 IST
    expect(advanceDue('2026-02-28T19:00:00.000Z', 'monthly', 1)).toBe('2026-03-31T19:00:00.000Z');
  });
  it('moves a yearly 29 Feb to 28 Feb', () => {
    expect(advanceDue('2028-02-29T06:00:00.000Z', 'yearly', 1)).toBe('2029-02-28T06:00:00.000Z');
  });
});

describe('recurring rules', () => {
  let db: DatabaseSync;
  let env: Env;
  const DAY = 86_400_000;
  const ago = (days: number) => new Date(Date.now() - days * DAY - 60_000).toISOString();
  const call = async (method: string, path: string, body: unknown = {}) => {
    const url = new URL('https://x.test' + path);
    const r = await route(new Request(url, { method, body: JSON.stringify(body) }), url, env);
    return (await r.json()) as any;
  };
  const rule = (extra: object = {}) =>
    call('POST', '/api/recurring', {
      name: 'Milk',
      type: 'expense',
      accountId: 'A',
      amount: 50,
      frequency: 'daily',
      ...extra,
    });
  const get = (id: string) =>
    db.prepare('SELECT * FROM recurring_rules WHERE id=?').get(id) as Record<string, any>;
  const count = () => (db.prepare('SELECT COUNT(*) AS n FROM transactions').get() as any).n;

  beforeEach(() => {
    ({ db, env } = sqliteEnv());
    db.exec(`INSERT INTO accounts (id,name,opening_balance_at,created_at,updated_at)
      VALUES ('A','Bank','x','x','x')`);
  });
  afterEach(() => db.close());

  it('catches up on every missed occurrence in one run, once', async () => {
    const r = await rule({ nextDueAt: ago(4) });
    expect(await runRecurring(env)).toEqual({ created: 5, skipped: 0, deactivated: 0 });
    expect(get(r.id).next_due_at > new Date().toISOString()).toBe(true);
    expect(await runRecurring(env)).toEqual({ created: 0, skipped: 0, deactivated: 0 });
    expect(count()).toBe(5);
    const audits = db.prepare(
      "SELECT COUNT(*) AS n FROM audit_log WHERE entity_type='transaction'"
    );
    expect(audits.get()).toEqual({ n: 5 });
  });

  it('stops at the payment limit, then switches the rule off', async () => {
    const r = await rule({ nextDueAt: ago(4), noOfPayments: 2 });
    expect((await runRecurring(env)).created).toBe(2);
    expect((await runRecurring(env)).deactivated).toBe(1);
    expect(get(r.id).is_active).toBe(0);
    expect(count()).toBe(2);
  });

  it('can clear the payment limit', async () => {
    const r = await rule({ noOfPayments: 3 });
    expect((await call('PUT', `/api/recurring/${r.id}`, { name: 'Milk' })).no_of_payments).toBe(3);
    const cleared = await call('PUT', `/api/recurring/${r.id}`, {
      name: 'Milk',
      noOfPayments: null,
    });
    expect(cleared.no_of_payments).toBeNull();
  });

  it('does not fill in the time a rule was paused', async () => {
    const r = await rule({ nextDueAt: ago(10) });
    await call('PATCH', `/api/recurring/${r.id}/toggle`);
    expect((await runRecurring(env)).created).toBe(0);
    await call('PATCH', `/api/recurring/${r.id}/toggle`);
    expect(get(r.id).next_due_at > new Date().toISOString()).toBe(true);
    expect((await runRecurring(env)).created).toBe(0);
  });

  it('generates the next occurrence on demand', async () => {
    const r = await rule({ nextDueAt: '2099-01-31T06:00:00Z', frequency: 'monthly' });
    await call('POST', `/api/recurring/${r.id}/generate`);
    const second = await call('POST', `/api/recurring/${r.id}/generate`);
    expect(second.rule.next_due_at).toBe('2099-03-31T06:00:00.000Z');
    // Choosing a new date also chooses the day from then on.
    await call('PUT', `/api/recurring/${r.id}`, {
      name: 'Milk',
      nextDueAt: '2099-02-28T06:00:00Z',
    });
    expect((await call('POST', `/api/recurring/${r.id}/skip`)).nextDue).toBe(
      '2099-03-28T06:00:00.000Z'
    );
  });
});
