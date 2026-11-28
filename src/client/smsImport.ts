// Pure helpers for the screenshot import (no DOM), so they can be unit-tested.
import type { Account, PaymentMethod, SmsMapping, TxView, Category } from '../shared/types';
import type { ParsedSms } from '../shared/smsParse';

export type Target = { accountId: string; methodId: string };

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Where a rule sends a transaction, or null when its method/account no longer exists. */
export function mappingTarget(
  m: SmsMapping,
  accounts: Account[],
  methods: PaymentMethod[]
): Target | null {
  if (m.payment_method_id) {
    const pm = methods.find((x) => x.id === m.payment_method_id);
    if (!pm || !accounts.some((a) => a.id === pm.account_id)) return null;
    return { accountId: pm.account_id, methodId: pm.id };
  }
  if (!m.account_id || !accounts.some((a) => a.id === m.account_id)) return null;
  // Account-only rule: pick the method only when the account has exactly one open method.
  const open = methods.filter((x) => x.account_id === m.account_id && x.is_active);
  return { accountId: m.account_id, methodId: open.length === 1 ? open[0].id : '' };
}

export function mappingMatches(m: SmsMapping, msg: Pick<ParsedSms, 'raw' | 'last4'>): boolean {
  if (!m.match_text && !m.last4) return false;
  if (m.match_text && !norm(msg.raw).includes(norm(m.match_text))) return false;
  if (m.last4 && !(msg.last4 && msg.last4.endsWith(m.last4))) return false;
  return true;
}

/**
 * The first rule that matches the message and still points at a live target.
 * Rules with both bank text and digits win over rules with only one of them;
 * otherwise the oldest rule wins.
 */
export function matchMapping(
  msg: Pick<ParsedSms, 'raw' | 'last4'>,
  mappings: SmsMapping[],
  accounts: Account[],
  methods: PaymentMethod[]
): { mapping: SmsMapping; target: Target } | null {
  const specific = (m: SmsMapping) => (m.match_text && m.last4 ? 0 : 1);
  const ordered = mappings
    .map((m, i) => ({ m, i }))
    .sort((a, b) => specific(a.m) - specific(b.m) || a.i - b.i);
  for (const { m } of ordered) {
    if (!mappingMatches(m, msg)) continue;
    const target = mappingTarget(m, accounts, methods);
    if (target) return { mapping: m, target };
  }
  return null;
}

export const DUPLICATE_WINDOW_MS = 2 * 60 * 1000;

/** An existing transaction that looks like the same payment (same amount and type, within 2 minutes). */
export function findDuplicate(
  q: { type: string; amountMinor: number; occurredAt: string | null; accountId: string },
  transactions: TxView[]
): TxView | null {
  if (!q.occurredAt) return null;
  const t = Date.parse(q.occurredAt);
  if (Number.isNaN(t)) return null;
  return (
    transactions.find(
      (x) =>
        !x.deleted_at &&
        x.transaction_type === q.type &&
        x.amount_minor === q.amountMinor &&
        (!q.accountId || x.account_id === q.accountId) &&
        Math.abs(Date.parse(x.occurred_at) - t) <= DUPLICATE_WINDOW_MS
    ) ?? null
  );
}

/** The "Uncategorized" category (usable for expense and income) to start rows with, or ''. */
export function defaultCategoryId(categories: Category[]): string {
  const c = categories.find(
    (x) => !x.parent_id && x.kind === 'both' && x.name.trim().toLowerCase() === 'uncategorized'
  );
  return c ? c.id : '';
}

/**
 * Combine messages read from several screenshots: drop exact repeats (the same
 * message on two overlapping screenshots), and drop a message cut off before its
 * date when the full copy of it (same amount, type and card) was also read.
 */
export function mergeParsed(lists: ParsedSms[][]): ParsedSms[] {
  const all = lists.flat();
  const seen = new Set<string>();
  const out: ParsedSms[] = [];
  for (const m of all) {
    const key = `${m.amountMinor}|${m.type}|${m.occurredAt}|${m.last4}|${m.party}`;
    if (seen.has(key)) continue;
    if (
      !m.occurredAt &&
      all.some(
        (o) =>
          o.occurredAt &&
          o.amountMinor === m.amountMinor &&
          o.type === m.type &&
          o.last4 === m.last4
      )
    )
      continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/**
 * The saved payee whose name matches the name in the message, ignoring case,
 * extra spaces and a leading title ("Mr Ajay Tanwani" -> "Ajay Tanwani"). '' when none.
 */
export function matchPayee(party: string, payees: { name: string }[]): string {
  const strip = (s: string) =>
    norm(s)
      .replace(/^(mr|mrs|ms|miss|dr|shri|smt)\.?\s+/, '')
      .trim();
  const want = strip(party);
  if (!want) return '';
  return payees.find((p) => strip(p.name) === want)?.name ?? '';
}

/** Label for the "remember" rule a message would create, e.g. "YES BANK ••7846". */
export function ruleLabel(m: { match_text: string; last4: string }): string {
  return [m.match_text, m.last4 ? `••${m.last4}` : ''].filter(Boolean).join(' ');
}
