// Reads bank SMS text (as recognised from a screenshot) into transactions.
// Pure, so it can be unit-tested. It doesn't depend on one bank's wording: it
// finds each transaction amount, then looks around it for the expense/income
// word, date, time, card number, bank and name, in whatever order they come.
// OCR noise (wrapped lines, "SIM1 08:51" bubble times, "Nov 24, Tue" chat date
// separators, a misread O for 0) is tolerated where it's cheap to.
import { IST_OFFSET_MS } from './period';
import type { TxType } from './types';

export interface ParsedSms {
  /** The message text the fields were read from (whitespace-normalised). */
  raw: string;
  amountMinor: number;
  type: TxType;
  /** True when no expense/income word was found (the type defaults to expense). */
  typeGuessed: boolean;
  /** UTC ISO, or null when no date could be found at all. */
  occurredAt: string | null;
  /** Where the date came from: the message itself, or the chat's date separator. */
  dateFrom: 'message' | 'chat' | 'none';
  /** False when neither the message nor its bubble showed a time (00:00 is used). */
  timeFound: boolean;
  /** Last digits of the card/account ('' when not found). */
  last4: string;
  /** e.g. "YES BANK", "SBI" ('' when not found). */
  bank: string;
  /** Merchant / person, title-cased ('' when not found). */
  party: string;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MON = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?';
const DOW = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*';

// "INR 1,360.00", "Rs.773.69", "₹ 250", "Amt: 99", "500.00 INR"
const NUM = '([0-9Oo][0-9Oo,]*(?:\\.[0-9Oo]{1,2})?)';
const AMOUNT = new RegExp(
  `(?:\\b(?:INR|Rs|Amt)\\b\\.?|₹)\\s*:?\\s*${NUM}|` +
    // "500.00 INR" (needs paise, so a time such as "08:51 INR" isn't read as 51)
    `(?<![\\d:.,/])\\b([0-9][0-9,]*\\.[0-9]{2})\\s*(?:\\bINR\\b|₹|\\bRs\\b)|` +
    // "debited by 500.00", "credited with 1,000" (SBI and others leave out the currency)
    `\\b(?:debited|credited)\\s+(?:by|for|with)\\s+${NUM}`,
  'gi'
);
// An amount right after these words is a balance or limit, not a payment.
const NOT_TXN =
  /(?:\bavl|\bavail\w*|\bbal\w*|\blimit|\blmt|\boutstanding|\bdue|\bo\/s|\bcashback|\breward\w*)[^0-9]{0,18}$/i;

const EXPENSE_WORDS =
  /\b(spent|debited|paid|sent|withdrawn|withdrawal|purchase[ds]?|charged|deducted|used|payment of)\b/gi;
const INCOME_WORDS = /\b(credited|received|deposited|refund(?:ed)?|reversed|reversal)\b/gi;
// Words that can open a message, used to find where it starts before its amount.
const LEAD =
  /\b(?:dear|sent|paid|spent|debited|credited|received|your|a\/c|acct|account|txn|transaction|purchase|refund)\b/gi;
// "SIM1 SIM1 08:51" or "SIM2 10:54 pm" under a bubble.
const BUBBLE_TIME = /\bSIM\s?\d(?:\s+SIM\s?\d)?\s+(\d{1,2}):(\d{2})(?:\s*([AaPp])\.?\s*[Mm]\.?)?/g;
// "Nov 24, Tue", "Tue, 24 Nov", "Today", "Yesterday" between bubbles.
const CHAT_DATE = new RegExp(
  `\\b${MON}\\s+(\\d{1,2}),?\\s+${DOW}\\b|\\b${DOW},?\\s+(\\d{1,2})\\s+${MON}|\\b(Today|Yesterday)\\b`,
  'gi'
);

type Ymd = { y: number | null; m: number; d: number };

function amountMinor(s: string): number {
  const n = Number(s.replace(/[Oo]/g, '0').replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

const monthNum = (s: string) => MONTHS.indexOf(s.slice(0, 3).toLowerCase()) + 1;
const fullYear = (s: string) => (s.length === 2 ? 2000 + Number(s) : Number(s));

/** The first date written in a message (with the year when it has one), and where it ends. */
function findDate(s: string): { date: Ymd; index: number; end: number } | null {
  const patterns: [RegExp, (m: RegExpExecArray) => Ymd][] = [
    // 2026-11-24
    [/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/, (m) => ({ y: +m[1], m: +m[2], d: +m[3] })],
    // 24-11-2026, 24/11/26, 24.11.2026
    [
      /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/,
      (m) => ({ y: fullYear(m[3]), m: +m[2], d: +m[1] }),
    ],
    // 24-Nov-26, 24 Nov 2026, 24Nov2026, 24-Nov
    [
      new RegExp(`\\b(\\d{1,2})[-\\s]?${MON}(?:[-\\s,]*(\\d{4}|\\d{2})\\b)?`, 'i'),
      (m) => ({ y: m[3] ? fullYear(m[3]) : null, m: monthNum(m[2]), d: +m[1] }),
    ],
    // Nov 24, 2026
    [
      new RegExp(`\\b${MON}\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, 'i'),
      (m) => ({ y: +m[3], m: monthNum(m[1]), d: +m[2] }),
    ],
  ];
  let best: { date: Ymd; index: number; end: number } | null = null;
  for (const [re, read] of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    const date = read(m);
    if (date.m < 1 || date.m > 12 || date.d < 1 || date.d > 31) continue;
    if (date.y !== null && (date.y < 2000 || date.y > 2099)) continue;
    // A year-less "24 Nov" only counts after "on" (otherwise it's often noise).
    if (date.y === null && !/\bon\s*$/i.test(s.slice(0, m.index))) continue;
    if (!best || m.index < best.index) best = { date, index: m.index, end: m.index + m[0].length };
  }
  return best;
}

type Hms = { h: number; mi: number; s: number };

function toHms(h: string, mi: string, s: string | undefined, ap: string | undefined): Hms | null {
  let hour = Number(h);
  const min = Number(mi);
  const sec = s ? Number(s) : 0;
  const a = ap?.toLowerCase();
  if (a) {
    if (hour < 1 || hour > 12) return null;
    if (a === 'p' && hour < 12) hour += 12;
    if (a === 'a' && hour === 12) hour = 0;
  }
  if (hour > 23 || min > 59 || sec > 59) return null;
  return { h: hour, mi: min, s: sec };
}

const TIME = /(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp])\.?\s*[Mm]\.?)?/;

function istToIso(d: Ymd & { y: number }, t: Hms): string | null {
  const utc = Date.UTC(d.y, d.m - 1, d.d, t.h, t.mi, t.s);
  if (new Date(utc).getUTCDate() !== d.d) return null; // e.g. 31-02
  return new Date(utc - IST_OFFSET_MS).toISOString();
}

function istYmd(ms: number): Ymd & { y: number } {
  const d = new Date(ms + IST_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/(^|[\s.&'-])([a-z])/g, (_, p, c) => p + c.toUpperCase());
}

function cleanParty(s: string): string {
  const t = s
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:.,-]+|[\s:.,-]+$/g, '');
  if (
    !t ||
    /^(your|you|my|a\/?c|ac|acct|account|card|bank|vpa|upi|rs|inr|amt|neft|imps|rtgs)\b/i.test(t)
  )
    return '';
  if (!/[a-z]{2}/i.test(t)) return ''; // numbers, refs
  if (/\b(bank|a\/c|acct|card)\b/i.test(t) && !/@/.test(t)) return ''; // "HDFC Bank A/C *1234"
  return t.includes('@') ? t.toLowerCase() : titleCase(t);
}

const CARD_PATTERNS = [
  /\b(?:card|a\/c|acct|account|ac)\b\.?\s*(?:no\.?|number|ending(?:\s+(?:with|in))?)?\s*[:#]?\s*(?:[Xx*.]+\s*)?(\d{3,4})\b/i,
  /\bending(?:\s+(?:with|in))?\s+[Xx*]*(\d{4})\b/i,
  /(?:[Xx]{1,}|\*{1,}|\.{2,})(\d{4})\b/,
];

function findLast4(s: string): string {
  for (const re of CARD_PATTERNS) {
    const m = s.match(re);
    if (m) return m[1];
  }
  return '';
}

const KNOWN_BANKS: [RegExp, string][] = [
  [/\bSBI\b/i, 'SBI'],
  [/\bHDFC\b/i, 'HDFC'],
  [/\bICICI\b/i, 'ICICI'],
  [/\bAxis\b/i, 'AXIS'],
  [/\bKotak\b/i, 'KOTAK'],
  [/\bIDFC\b/i, 'IDFC'],
  [/\bIndusInd\b/i, 'INDUSIND'],
  [/\bRBL\b/i, 'RBL'],
  [/\b(?:Amex|American Express)\b/i, 'AMEX'],
  [/\bOneCard\b/i, 'ONECARD'],
  [/\bKiwi\b/i, 'KIWI'],
  [/\bPNB\b/i, 'PNB'],
  [/\b(?:BOB|Bank of Baroda)\b/i, 'BOB'],
  [/\bCanara\b/i, 'CANARA'],
  [/\bFederal\b/i, 'FEDERAL'],
  [/\bAU\s+(?:Small|Bank|Card)/i, 'AU'],
];

function findBank(s: string): string {
  for (const m of s.matchAll(/\b([A-Za-z]{2,12})\s+bank\b/gi)) {
    if (!/^(your|the|my|our|any|from|to|at|of|by|in)$/i.test(m[1]))
      return `${m[1]} BANK`.toUpperCase();
  }
  for (const [re, name] of KNOWN_BANKS) if (re.test(s)) return name;
  return '';
}

const NAME = "([A-Za-z0-9&'._@\\-][A-Za-z0-9&'._@\\- ]{1,40}?)";
const NAME_END =
  '(?=\\s+(?:on|via|ref|refno|ref\\s*no|upi|avl|bal|info|dt|date|if|not|thru|using)\\b|\\s*[.,;(]\\s|\\s*\\d{1,2}[-/.]|\\s*$)';

function findParty(s: string, type: TxType): string {
  const at = s.match(/(?:^|\s)@\s*(?:UPI[\s_-]*)?([^@]+?)(?=\s+\d{1,2}[-/.]|\s+on\b|$)/i);
  if (at) {
    const p = cleanParty(at[1]);
    if (p) return p;
  }
  // "UPI/P2M/432112345/ZOMATO LTD" (Axis and others)
  const upi = s.match(
    /\bUPI\/[A-Z0-9]+\/\d+\/([A-Za-z0-9 &.'-]+?)(?=\s+(?:not|if|ref)\b|\s*[.,;]|\s*$)/i
  );
  if (upi) {
    const p = cleanParty(upi[1]);
    if (p) return p;
  }
  // "...; AMAZON credited." (ICICI: the payee is the one credited)
  if (type === 'expense') {
    const cr = s.match(new RegExp(`[;.]\\s*${NAME}\\s+credited\\b`, 'i'));
    if (cr) {
      const p = cleanParty(cr[1]);
      if (p) return p;
    }
  }
  const info = s.match(new RegExp(`\\bInfo[:\\s-]+${NAME}${NAME_END}`, 'i'));
  // Expenses go "to/at" someone, income comes "from/by" someone; try the likely words first.
  const words =
    type === 'income' ? ['from', 'by', 'to', 'at'] : ['at', 'to', 'towards', 'from', 'by'];
  for (const w of words) {
    for (const m of s.matchAll(new RegExp(`\\b${w}\\s+(?:VPA\\s+)?${NAME}${NAME_END}`, 'gi'))) {
      const p = cleanParty(m[1]);
      if (p) return p;
    }
  }
  return info ? cleanParty(info[1]) : '';
}

/** The expense/income word nearest to the amount, or null when there is none. */
function findType(s: string, amountAt: number): TxType | null {
  let best: { type: TxType; dist: number } | null = null;
  for (const [re, type] of [
    [EXPENSE_WORDS, 'expense'],
    [INCOME_WORDS, 'income'],
  ] as [RegExp, TxType][]) {
    for (const m of s.matchAll(re)) {
      const i = m.index ?? 0;
      const dist = i < amountAt ? amountAt - (i + m[0].length) : i - amountAt;
      if (!best || dist < best.dist) best = { type, dist };
    }
  }
  return best ? best.type : null;
}

type Found = { index: number; end: number; minor: number };

function findAmounts(flat: string): Found[] {
  const out: Found[] = [];
  for (const m of flat.matchAll(AMOUNT)) {
    const index = m.index ?? 0;
    const minor = amountMinor(m[1] ?? m[2] ?? m[3]);
    if (!(minor > 0)) continue;
    if (NOT_TXN.test(flat.slice(Math.max(0, index - 30), index))) continue;
    out.push({ index, end: index + m[0].length, minor });
  }
  return out;
}

/**
 * Every bank message found in `text`, in order, without exact repeats.
 * `nowMs` is used for "Today"/"Yesterday" and for a chat date with no year.
 */
export function parseSmsText(text: string, nowMs: number = Date.now()): ParsedSms[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const amounts = findAmounts(flat);
  if (!amounts.length) return [];

  const bubbles = [...flat.matchAll(BUBBLE_TIME)].map((m) => ({
    index: m.index ?? 0,
    end: (m.index ?? 0) + m[0].length,
    time: toHms(m[1], m[2], undefined, m[3]),
  }));
  const chatDates = [...flat.matchAll(CHAT_DATE)].map((m) => {
    const today = istYmd(nowMs);
    let date: Ymd;
    if (m[5]) {
      date = m[5].toLowerCase() === 'today' ? today : istYmd(nowMs - 86_400_000);
    } else if (m[1]) date = { y: null, m: monthNum(m[1]), d: +m[2] };
    else date = { y: null, m: monthNum(m[4]), d: +m[3] };
    return { index: m.index ?? 0, end: (m.index ?? 0) + m[0].length, date };
  });

  // Where each message starts: at the earliest "opening" word shortly before its
  // amount, but never before the previous amount or a bubble time / chat date.
  const starts = amounts.map((a, i) => {
    let floor = i ? amounts[i - 1].end : 0;
    for (const b of [...bubbles, ...chatDates])
      if (b.end <= a.index && b.end > floor) floor = b.end;
    let from = Math.max(floor, a.index - 45);
    // ...and not before the end of the previous sentence ("…if not you? Sent Rs.500").
    const base = from;
    for (const m of flat.slice(base, a.index).matchAll(/[.?!]\s+(?=[A-Z])/g))
      from = base + (m.index ?? 0) + m[0].length;
    const window = flat.slice(from, a.index);
    const lead = [...window.matchAll(LEAD)][0];
    if (!lead) return a.index;
    // Keep a bank name just before it ("ICICI Bank Acct XX123 debited ...").
    const before = window.slice(0, lead.index);
    const bank = before.match(/\b[A-Za-z]{2,12}\s+bank\b\W*$/i);
    return from + (bank ? (bank.index ?? 0) : (lead.index ?? 0));
  });

  const out: ParsedSms[] = [];
  const seen = new Set<string>();
  amounts.forEach((a, i) => {
    const start = starts[i];
    const end = i + 1 < amounts.length ? starts[i + 1] : flat.length;
    if (end <= start) return;
    const segment = flat.slice(start, end);
    const amountAt = a.index - start;

    // Bubble times and chat dates are screen labels, not message text.
    let raw = segment;
    for (const b of bubbles)
      if (b.index >= start && b.end <= end) raw = raw.replace(flat.slice(b.index, b.end), ' ');
    for (const c of chatDates)
      if (c.index >= start && c.end <= end) raw = raw.replace(flat.slice(c.index, c.end), ' ');
    raw = raw.replace(/\s+/g, ' ').trim();

    const typeFound = findType(segment, amountAt);
    const type = typeFound ?? 'expense';

    // Date: from the message; else the chat separator above it.
    const dm = findDate(raw);
    let date: Ymd | null = dm ? dm.date : null;
    let dateFrom: ParsedSms['dateFrom'] = dm ? 'message' : 'none';
    if (!date) {
      const above = chatDates.filter((c) => c.index < start).pop();
      if (above) {
        date = above.date;
        dateFrom = 'chat';
      }
    }
    // Time: next to the date in the message; else the bubble time under it.
    let time: Hms | null = null;
    if (dm) {
      const after = raw
        .slice(dm.end, dm.end + 16)
        .match(new RegExp(`^[\\s,:]*(?:at\\s+)?${TIME.source}`));
      if (after) time = toHms(after[1], after[2], after[3], after[4]);
    }
    if (!time) {
      const t = raw.match(new RegExp(`(?:^|[\\s,])(?:at\\s+)?${TIME.source}(?=\\s|[.,]|$)`));
      if (t) time = toHms(t[1], t[2], t[3], t[4]);
    }
    if (!time) {
      const bubble = bubbles.find((b) => b.index >= a.end && b.index < end && b.time);
      if (bubble) time = bubble.time;
    }
    let occurredAt: string | null = null;
    if (date) {
      const y =
        date.y ??
        (() => {
          // No year: take it from any full date on screen, else this year (or last
          // year when that would put the date in the future).
          const known = out.find((o) => o.dateFrom === 'message' && o.occurredAt);
          if (known) return istYmd(Date.parse(known.occurredAt!)).y;
          const now = istYmd(nowMs);
          return date!.m > now.m ? now.y - 1 : now.y;
        })();
      occurredAt = istToIso({ y, m: date.m, d: date.d }, time ?? { h: 0, mi: 0, s: 0 });
      if (!occurredAt) dateFrom = 'none';
    }

    // Card and name are read from the part before the date first, so text further
    // on (e.g. "SMS BLKCC 7846 to 9840909000 if not you") isn't mistaken for them.
    const head = dm ? raw.slice(0, dm.index) : raw;
    const msg: ParsedSms = {
      raw,
      amountMinor: a.minor,
      type,
      typeGuessed: !typeFound,
      occurredAt,
      dateFrom: occurredAt ? dateFrom : 'none',
      timeFound: !!time,
      last4: findLast4(head) || findLast4(raw),
      bank: findBank(raw),
      party: findParty(head, type) || findParty(raw, type),
    };
    const key = `${msg.amountMinor}|${msg.type}|${msg.occurredAt}|${msg.last4}|${msg.party}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(msg);
  });
  return out;
}
