// Reads bank SMS text (as recognised from a screenshot) into transactions.
// Pure, so it can be unit-tested; OCR noise (wrapped lines, stray UI text
// such as "SIM1 08:51", a misread O for 0) is tolerated where it's cheap to.
import { IST_OFFSET_MS } from './period';
import type { TxType } from './types';

export interface ParsedSms {
  /** The message text the fields were read from (whitespace-normalised). */
  raw: string;
  amountMinor: number;
  type: TxType;
  /** UTC ISO, or null when the message had no readable date. */
  occurredAt: string | null;
  /** Last digits of the card/account ('' when not found). */
  last4: string;
  /** e.g. "YES BANK" ('' when not found). */
  bank: string;
  /** Merchant / person, title-cased ('' when not found). */
  party: string;
}

// A message starts at "INR 1,360.00 spent" / "Rs.500 debited" / "₹250 credited" ...
const ANCHOR =
  /(?:INR|Rs\.?|₹)\s*([0-9Oo][0-9Oo,]*(?:\.[0-9Oo]{1,2})?)\s*(?:has\s+been\s+|is\s+|was\s+)?(spent|debited|withdrawn|paid|credited|received|deposited|refunded)\b/gi;
const INCOME_WORDS = new Set(['credited', 'received', 'deposited', 'refunded']);

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
// 24-11-2026 08:51:26 am · 24/11/26 · 24-Nov-2026 · 24-11-2026, 10:54 PM
const DATE =
  /(\d{1,2})[-/.](\d{1,2}|[A-Za-z]{3})[-/.](\d{4}|\d{2})(?:[\s,]+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp])\.?\s*[Mm]\.?)?)?/;

function amountMinor(s: string): number {
  const n = Number(s.replace(/[Oo]/g, '0').replace(/,/g, ''));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function parseDate(m: RegExpMatchArray): string | null {
  const day = Number(m[1]);
  const mon = /^\d+$/.test(m[2]) ? Number(m[2]) : MONTHS.indexOf(m[2].toLowerCase()) + 1;
  let year = Number(m[3]);
  if (m[3].length === 2) year += 2000;
  let hour = m[4] ? Number(m[4]) : 0;
  const min = m[5] ? Number(m[5]) : 0;
  const sec = m[6] ? Number(m[6]) : 0;
  const ampm = m[7]?.toLowerCase();
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    if (ampm === 'p' && hour < 12) hour += 12;
    if (ampm === 'a' && hour === 12) hour = 0;
  }
  if (mon < 1 || mon > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return null;
  const utc = Date.UTC(year, mon - 1, day, hour, min, sec);
  const check = new Date(utc);
  if (check.getUTCDate() !== day) return null; // e.g. 31-02
  return new Date(utc - IST_OFFSET_MS).toISOString();
}

function titleCase(s: string): string {
  return s.toLowerCase().replace(/(^|[\s.&'-])([a-z])/g, (_, p, c) => p + c.toUpperCase());
}

function cleanParty(s: string): string {
  const t = s
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s:.,-]+|[\s:.,-]+$/g, '');
  return t ? titleCase(t) : '';
}

function findLast4(s: string): string {
  const m =
    s.match(
      /\b(?:card|a\/c|acct|account|ac)\b\s*(?:no\.?|ending(?:\s+with)?)?\s*[:#]?\s*[Xx*.]*\s*(\d{3,4})\b/i
    ) || s.match(/[Xx*]{1,}(\d{4})\b/);
  return m ? m[1] : '';
}

function findParty(s: string): string {
  const at = s.match(/(?:^|\s)@\s*(?:UPI[\s_-]*)?([^@]+)$/i);
  if (at) return cleanParty(at[1]);
  const word = s.match(
    /\b(?:at|to|towards|from|by)\s+([A-Za-z0-9&'._\- ]{2,40}?)\s*(?:\bon\b|\bvia\b|\bref\b|$)/i
  );
  return word ? cleanParty(word[1]) : '';
}

/** Every bank message found in `text`, in order, without exact repeats. */
export function parseSmsText(text: string): ParsedSms[] {
  const flat = text.replace(/\s+/g, ' ').trim();
  const anchors = [...flat.matchAll(ANCHOR)];
  const out: ParsedSms[] = [];
  const seen = new Set<string>();
  anchors.forEach((a, i) => {
    const start = a.index ?? 0;
    const end = i + 1 < anchors.length ? (anchors[i + 1].index ?? flat.length) : flat.length;
    const raw = flat.slice(start, end).trim();
    const amount = amountMinor(a[1]);
    if (!(amount > 0)) return;
    const afterAnchor = raw.slice(a[0].length);
    const dm = afterAnchor.match(DATE);
    // Card and party are read from the part before the date, so text such as
    // "SMS BLKCC 7846 to 9840909000 if not you" further on is not mistaken for them.
    const head = dm ? afterAnchor.slice(0, dm.index) : afterAnchor;
    const bank = raw.match(/\b([A-Za-z]{2,12})\s+bank\b/i);
    const msg: ParsedSms = {
      raw,
      amountMinor: amount,
      type: INCOME_WORDS.has(a[2].toLowerCase()) ? 'income' : 'expense',
      occurredAt: dm ? parseDate(dm) : null,
      last4: findLast4(head) || findLast4(raw),
      bank: bank ? `${bank[1]} BANK`.toUpperCase() : '',
      party: findParty(head),
    };
    const key = `${msg.amountMinor}|${msg.type}|${msg.occurredAt}|${msg.last4}|${msg.party}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(msg);
  });
  return out;
}
