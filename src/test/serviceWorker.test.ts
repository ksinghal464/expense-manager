import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// public/sw.js run against an in-memory cache and a network we can break.
type Net = (path: string) => Response | Promise<Response>;
const ORIGIN = 'https://app.test';
const pathOf = (r: string | { url: string }) =>
  new URL(typeof r === 'string' ? r : r.url, ORIGIN).pathname;
const html = (v: string) =>
  new Response(`<link href="/assets/${v}.css"><script src="/assets/${v}.js"></script>`, {
    headers: { 'content-type': 'text/html' },
  });
const online =
  (v: string): Net =>
  (p) =>
    p === '/'
      ? html(v)
      : p.startsWith(`/assets/${v}.`)
        ? new Response(p)
        : new Response('', { status: 404 });
const offline: Net = () => Promise.reject(new TypeError('Failed to fetch'));
const stalled: Net = () => new Promise(() => {});

let store: Map<string, Response>;
let net: Net;
let on: Record<string, (e: unknown) => void>;

beforeEach(() => {
  vi.useFakeTimers();
  store = new Map();
  on = {};
  const cache = {
    match: async (r: string) => store.get(pathOf(r))?.clone(),
    put: async (r: string, res: Response) => void store.set(pathOf(r), res),
    delete: async (r: string) => store.delete(pathOf(r)),
    keys: async () => [...store.keys()].map((p) => ({ url: ORIGIN + p })),
  };
  runInNewContext(readFileSync('public/sw.js', 'utf8'), {
    self: {
      addEventListener: (k: string, fn: (e: unknown) => void) => (on[k] = fn),
      skipWaiting() {},
      location: { origin: ORIGIN },
    },
    caches: { open: async () => cache },
    fetch: async (r: string) => net(pathOf(r)),
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    URL,
    Response,
  });
});
afterEach(() => vi.useRealTimers());

async function install() {
  let done: Promise<unknown> = Promise.resolve();
  on.install({ waitUntil: (p: Promise<unknown>) => (done = p) });
  await done;
}
/** Opens the app; returns the build the page belongs to. */
async function openApp(): Promise<string | undefined> {
  let res: Promise<Response>;
  on.fetch({
    request: { method: 'GET', mode: 'navigate', url: ORIGIN + '/' },
    respondWith: (p: Promise<Response>) => (res = p),
    waitUntil: () => {},
  });
  await vi.advanceTimersByTimeAsync(3100);
  return (await (await res!).text()).match(/assets\/(\w+)\.js/)?.[1];
}

describe('opening the app', () => {
  it('works offline after a single visit, files included', async () => {
    net = online('v1');
    await install();
    expect([...store.keys()].sort()).toEqual(['/', '/assets/v1.css', '/assets/v1.js']);
    net = offline;
    expect(await openApp()).toBe('v1');
  });

  it('uses the saved page when the network stalls', async () => {
    net = online('v1');
    await install();
    net = stalled;
    expect(await openApp()).toBe('v1');
  });

  it('never opens a new version whose files did not arrive', async () => {
    net = online('v1');
    await install();
    for (const broken of [offline, stalled, () => new Response('', { status: 404 })]) {
      net = (p) => (p === '/' ? html('v2') : broken(p));
      expect(await openApp()).toBe('v1');
      expect(store.has('/assets/v1.js')).toBe(true);
    }
  });

  it('switches to a new version when it is complete and drops the old files', async () => {
    net = online('v1');
    await install();
    net = online('v2');
    expect(await openApp()).toBe('v2');
    expect([...store.keys()].sort()).toEqual(['/', '/assets/v2.css', '/assets/v2.js']);
  });
});
