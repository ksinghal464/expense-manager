import { describe, it, expect } from 'vitest';
import { requireAuth, handleLogin, handleLogout, clientNetwork } from '../worker/auth';
import { HttpError, type Env } from '../worker/http';
import { sqliteEnv } from './sqliteEnv';

function makeEnv(overrides: Partial<Env> = {}): Env {
  return sqliteEnv(overrides).env;
}

function req(headers: Record<string, string> = {}): { request: Request; url: URL } {
  const url = new URL('https://expense-manager.example.com/api/transactions');
  return { request: new Request(url, { headers }), url };
}

function cookieFromResponse(res: Response): string {
  const setCookie = res.headers.get('set-cookie') || '';
  return setCookie.split(';')[0];
}

describe('requireAuth', () => {
  it('fails closed when APP_PASSWORD is not configured', async () => {
    const env = makeEnv();
    const { request, url } = req();
    await expect(requireAuth(request, url, env)).rejects.toThrow(HttpError);
  });

  it('rejects a request with no session cookie', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const { request, url } = req();
    await expect(requireAuth(request, url, env)).rejects.toThrow(HttpError);
  });

  it('rejects a forged/garbage cookie', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const { request, url } = req({ cookie: 'em_session=garbage.notasignature' });
    await expect(requireAuth(request, url, env)).rejects.toThrow(HttpError);
  });

  it('accepts the cookie issued by a successful login', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const loginRes = await handleLogin(
      new Request('https://x/api/login', {
        method: 'POST',
        body: JSON.stringify({ password: 'hunter2' }),
      }),
      env
    );
    expect(loginRes.status).toBe(200);
    const cookie = cookieFromResponse(loginRes);
    const { request, url } = req({ cookie });
    await expect(requireAuth(request, url, env)).resolves.not.toThrow();
  });

  it('rejects an incorrect password at login', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    await expect(
      handleLogin(
        new Request('https://x/api/login', {
          method: 'POST',
          body: JSON.stringify({ password: 'wrong' }),
        }),
        env
      )
    ).rejects.toThrow(HttpError);
  });

  it('a cookie signed with a different password is rejected', async () => {
    const envA = makeEnv({ APP_PASSWORD: 'hunter2' });
    const envB = makeEnv({ APP_PASSWORD: 'different' });
    const loginRes = await handleLogin(
      new Request('https://x/api/login', {
        method: 'POST',
        body: JSON.stringify({ password: 'hunter2' }),
      }),
      envA
    );
    const cookie = cookieFromResponse(loginRes);
    const { request, url } = req({ cookie });
    await expect(requireAuth(request, url, envB)).rejects.toThrow(HttpError);
  });

  it('logout clears the cookie', () => {
    const res = handleLogout();
    expect(res.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  it('always allows the Drive OAuth callback path, even unauthenticated', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const url = new URL('https://expense-manager.example.com/api/drive/callback?code=abc');
    const request = new Request(url);
    await expect(requireAuth(request, url, env)).resolves.not.toThrow();
  });

  it('requires a session to start the Drive OAuth connect flow', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const url = new URL('https://expense-manager.example.com/api/drive/connect');
    const request = new Request(url, { method: 'POST' });
    await expect(requireAuth(request, url, env)).rejects.toThrow(HttpError);
  });

  it('always allows the health check path', async () => {
    const env = makeEnv({ APP_PASSWORD: 'hunter2' });
    const url = new URL('https://expense-manager.example.com/api/health');
    const request = new Request(url);
    await expect(requireAuth(request, url, env)).resolves.not.toThrow();
  });
});

describe('login attempts', () => {
  const login = (env: Env, password: string, ip: string) =>
    handleLogin(
      new Request('https://x.test/api/login', {
        method: 'POST',
        headers: { 'cf-connecting-ip': ip },
        body: JSON.stringify({ password }),
      }),
      env
    ).then(
      (r) => r.status,
      (e: HttpError) => e.status
    );

  it('blocks a network after 10 wrong passwords, and only that network', async () => {
    const { db, env } = sqliteEnv({ APP_PASSWORD: 'pw' });
    for (let i = 0; i < 10; i++) expect(await login(env, 'no', '1.2.3.4')).toBe(401);
    expect(await login(env, 'pw', '1.2.3.4')).toBe(429);
    expect(await login(env, 'pw', '5.6.7.8')).toBe(200);
    // The window passes.
    db.prepare("UPDATE settings SET updated_at='2020-01-01T00:00:00.000Z'").run();
    expect(await login(env, 'no', '1.2.3.4')).toBe(401);
    expect(await login(env, 'pw', '1.2.3.4')).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'login%'").get()).toEqual({
      n: 0,
    });
  });

  it('treats one IPv6 /64 as one network', () => {
    const net = (ip: string) =>
      clientNetwork(new Request('https://x.test', { headers: { 'cf-connecting-ip': ip } }));
    expect(net('2001:db8:1:2:3:4:5:6')).toBe(net('2001:db8:1:2::9'));
    expect(net('2001:db8::1')).toBe('2001:db8:0:0');
    expect(net('10.0.0.1')).toBe('10.0.0.1');
  });
});
