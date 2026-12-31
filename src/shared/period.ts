/**
 * IST (Asia/Kolkata) date/period helpers. India uses a fixed +05:30 offset
 * with no DST, so a plain offset is exact and we avoid Intl/ICU entirely
 * (the Workers runtime may not load ICU data).
 */
export const IST_OFFSET_MS = 5.5 * 3600 * 1000; // +05:30

export type PeriodKind = 'day' | 'week' | 'month' | 'year';

/**
 * Start of the current period (weeks start Monday), computed in IST
 * wall-clock time and returned as a UTC ISO instant.
 */
export function periodStart(kind: PeriodKind, nowMs: number = Date.now()): string {
  const w = new Date(nowMs + IST_OFFSET_MS); // IST wall-clock read via UTC getters
  const y = w.getUTCFullYear();
  const m = w.getUTCMonth();
  const d = w.getUTCDate();
  let startWall: Date;
  if (kind === 'year') startWall = new Date(Date.UTC(y, 0, 1));
  else if (kind === 'month') startWall = new Date(Date.UTC(y, m, 1));
  else if (kind === 'day') startWall = new Date(Date.UTC(y, m, d));
  else {
    const dow = w.getUTCDay(); // 0=Sun .. 6=Sat
    const sinceMonday = (dow + 6) % 7;
    startWall = new Date(Date.UTC(y, m, d - sinceMonday));
  }
  return new Date(startWall.getTime() - IST_OFFSET_MS).toISOString();
}

/** Exclusive end of the current period: the start of the next one, as a UTC ISO instant. */
export function periodEnd(kind: PeriodKind, nowMs: number = Date.now()): string {
  const start = new Date(new Date(periodStart(kind, nowMs)).getTime() + IST_OFFSET_MS);
  if (kind === 'year') start.setUTCFullYear(start.getUTCFullYear() + 1);
  else if (kind === 'month') start.setUTCMonth(start.getUTCMonth() + 1);
  else start.setUTCDate(start.getUTCDate() + (kind === 'week' ? 7 : 1));
  return new Date(start.getTime() - IST_OFFSET_MS).toISOString();
}

/** UTC ISO instant for "N days ago" (wall-clock midnight IST), inclusive of today. */
export function daysAgo(n: number, nowMs: number = Date.now()): string {
  const w = new Date(nowMs + IST_OFFSET_MS);
  const startWall = new Date(
    Date.UTC(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate() - (n - 1))
  );
  return new Date(startWall.getTime() - IST_OFFSET_MS).toISOString();
}

/** Start of the *previous* calendar week/month (IST wall-clock), as a UTC ISO instant. */
export function previousPeriodStart(kind: 'week' | 'month', nowMs: number = Date.now()): string {
  const w = new Date(nowMs + IST_OFFSET_MS);
  const y = w.getUTCFullYear();
  const m = w.getUTCMonth();
  const d = w.getUTCDate();
  let startWall: Date;
  if (kind === 'month') startWall = new Date(Date.UTC(y, m - 1, 1));
  else {
    const dow = w.getUTCDay();
    const sinceMonday = (dow + 6) % 7;
    startWall = new Date(Date.UTC(y, m, d - sinceMonday - 7));
  }
  return new Date(startWall.getTime() - IST_OFFSET_MS).toISOString();
}

/** Convert an IST wall-clock date ("yyyy-MM-dd") and optional "HH:mm" to a UTC ISO instant. */
export function istDateTimeToUTC(date: string, time = '00:00'): string {
  const [y, m, d] = date.split('-').map(Number);
  const [hh, mm] = time.split(':').map(Number);
  const wallMs = Date.UTC(y || 1970, (m || 1) - 1, d || 1, hh || 0, mm || 0, 0);
  return new Date(wallMs - IST_OFFSET_MS).toISOString();
}

/** Convert an IST date string "dd-MM-yyyy" (legacy CSV format) to a UTC ISO instant. */
export function parseDDMMYYYY(dateStr: string): string | null {
  const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(String(dateStr).trim());
  if (!m) return null;
  const [, d, mo, y] = m;
  return istDateTimeToUTC(`${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}`);
}

/** A date in an import file: "dd-MM-yyyy" (legacy app) or "yyyy-MM-dd" (this app's own export). */
export function parseImportDate(dateStr: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr).trim());
  return parseDDMMYYYY(m ? `${m[3]}-${m[2]}-${m[1]}` : dateStr);
}

/** Format a UTC ISO instant as an IST wall-clock "yyyy-MM-dd". */
export function toISTDate(iso: string): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return '';
  const w = new Date(t.getTime() + IST_OFFSET_MS);
  return (
    `${w.getUTCFullYear()}-` +
    String(w.getUTCMonth() + 1).padStart(2, '0') +
    '-' +
    String(w.getUTCDate()).padStart(2, '0')
  );
}

/**
 * Canonical timeframe presets shared by the dashboard's default
 * (bootstrap) frames on the worker and the Dashboard's timeframe widgets on
 * the client, so the key/label/range mapping only exists in one place.
 * `to` is exclusive and keeps entries dated in the future out of e.g. "Today".
 */
export const PERIOD_PRESETS: {
  key: string;
  label: string;
  from: (nowMs: number) => string;
  to: (nowMs: number) => string | null;
}[] = [
  {
    key: 'today',
    label: 'Today',
    from: (n) => periodStart('day', n),
    to: (n) => periodEnd('day', n),
  },
  {
    key: 'week',
    label: 'This week',
    from: (n) => periodStart('week', n),
    to: (n) => periodEnd('week', n),
  },
  {
    key: 'month',
    label: 'This month',
    from: (n) => periodStart('month', n),
    to: (n) => periodEnd('month', n),
  },
  {
    key: 'ytd',
    label: 'This year (YTD)',
    from: (n) => periodStart('year', n),
    to: (n) => periodEnd('year', n),
  },
  {
    key: 'last30',
    label: 'Last 30 days',
    from: (n) => daysAgo(30, n),
    to: (n) => periodEnd('day', n),
  },
  {
    key: 'last12m',
    label: 'Last 12 months',
    from: (n) => daysAgo(365, n),
    to: (n) => periodEnd('day', n),
  },
  { key: 'all', label: 'All time', from: () => '1970-01-01T00:00:00.000Z', to: () => null },
];

/** IST timestamp for file names, e.g. "2026-10-30_1745" (sorts chronologically). */
export function fileStamp(iso: string = new Date().toISOString()): string {
  const w = new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString();
  return `${w.slice(0, 10)}_${w.slice(11, 13)}${w.slice(14, 16)}`;
}
