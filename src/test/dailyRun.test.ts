import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import worker from '../worker';
import { backupProblem } from '../worker/drive';
import { runRecurring } from '../worker/recurring';
import { route } from '../worker/routes';
import type { Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';

let db: DatabaseSync;
let env: Env;
beforeEach(() => {
  ({ db, env } = sqliteEnv());
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  db.close();
});

const set = (key: string, value: string) =>
  db
    .prepare('INSERT OR REPLACE INTO settings (key,value,updated_at) VALUES (?,?,?)')
    .run(key, value, '2026-01-01');

const addRule = async (name: string) => {
  const account = db.prepare('SELECT id FROM accounts LIMIT 1').get() as { id: string } | undefined;
  if (!account)
    db.exec(
      `INSERT INTO accounts (id,name,created_at,updated_at) VALUES ('a','Bank','2026','2026')`
    );
  const url = new URL('http://x/api/recurring');
  const res = await route(
    new Request(url, {
      method: 'POST',
      body: JSON.stringify({
        name,
        accountId: account?.id ?? 'a',
        type: 'expense',
        amount: 1,
        frequency: 'monthly',
        interval: 1,
        nextDueAt: new Date(Date.now() - 3600_000).toISOString(),
      }),
    }),
    url,
    env
  );
  expect(res.status, await res.clone().text()).toBeLessThan(300);
};

describe('daily run', () => {
  it('still creates the other entries when one rule fails, and reports the failure', async () => {
    await addRule('Bad');
    await addRule('Good');
    db.exec(`UPDATE recurring_rules SET next_due_at='1x' WHERE name='Bad'`); // not a usable date
    await expect(runRecurring(env)).rejects.toThrow();
    const made = db.prepare('SELECT description FROM transactions').all();
    expect(made.map((r) => r.description)).toEqual(['Good']);
  });

  it('still attempts the backup when the recurring entries fail', async () => {
    await addRule('Bad');
    db.exec(`UPDATE recurring_rules SET next_due_at='1x'`);
    Object.assign(env, { GOOGLE_OAUTH_CLIENT_ID: 'x', GOOGLE_OAUTH_CLIENT_SECRET: 'y' });
    set('drive_auto_backup', '1');
    set('drive_refresh_token', 'unreadable');
    await worker.scheduled({} as ScheduledEvent, env);
    // It got as far as the (unusable) saved sign-in, and Home can say so.
    expect((await backupProblem(env))?.reason).toBe('failed');
  });
});

describe('backupProblem', () => {
  const reason = async () => (await backupProblem(env))?.reason ?? null;
  it('speaks up only when the automatic backup is on and not working', async () => {
    set('drive_last_backup_error', 'x');
    expect(await reason()).toBeNull(); // automatic backup off
    set('drive_auto_backup', '1');
    expect(await reason()).toBe('disconnected');
    set('drive_disconnect_reason', 'manual');
    expect(await reason()).toBeNull(); // the user's own choice
    set('drive_refresh_token', 't');
    expect(await reason()).toBe('failed');
    db.exec(`DELETE FROM settings WHERE key='drive_last_backup_error'`);
    set('drive_last_backup_at', new Date(Date.now() - 86_400_000).toISOString());
    expect(await reason()).toBeNull();
    set('drive_last_backup_at', new Date(Date.now() - 5 * 86_400_000).toISOString());
    expect(await reason()).toBe('late');
  });
});
