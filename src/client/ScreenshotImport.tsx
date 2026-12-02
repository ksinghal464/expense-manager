import { useMemo, useState } from 'react';
import { api } from './api';
import { useStore } from './store';
import { CategoryPicker, Err, Field } from './ui';
import { DateTimeField } from './ClockPicker';
import {
  categoryDisplayName,
  dtLocalNow,
  fmtDateTime,
  money,
  parse,
  toIso,
  toInput,
  toLocalInput,
} from './lib';
import { parseSmsText, type ParsedSms } from '../shared/smsParse';
import {
  defaultCategoryId,
  findDuplicate,
  matchMapping,
  matchPayee,
  mergeParsed,
  ruleLabel,
} from './smsImport';
import { suggestCategory } from './suggest';
import type { TxStatus, TxType } from '../shared/types';

type Row = {
  key: string;
  msg: ParsedSms;
  include: boolean;
  type: TxType;
  amount: string;
  date: string;
  accountId: string;
  methodId: string;
  categoryId: string;
  /** The user chose the category, so payee/type changes no longer re-suggest it. */
  catPicked: boolean;
  description: string;
  payee: string;
  note: string;
  status: TxStatus;
  /** Rule that filled in the account/method, if any. */
  ruleId: string | null;
  remember: boolean;
  rememberAs: 'method' | 'account';
  /** Show the edit fields (rows that start out complete show a one-line summary). */
  expanded: boolean;
};

/** Things the reader wasn't sure about, shown on the row (which then starts unticked). */
function checks(m: ParsedSms): string[] {
  const out: string[] = [];
  if (m.typeGuessed) out.push("Couldn't tell if this is an expense or income. Check the type.");
  if (!m.occurredAt) out.push('No date found in this message. Check the date.');
  else if (!m.timeFound) out.push('No time found in this message. Check the time.');
  return out;
}
const needsCheck = (m: ParsedSms) => checks(m).length > 0;

/** Same card in the same bank: rows that a "remember" rule would cover together. */
const cardKey = (m: ParsedSms) => `${m.bank}|${m.last4}`;

async function readImages(files: File[], progress: (s: string) => void): Promise<string[]> {
  progress('Loading the text reader…');
  const { createWorker } = await import('tesseract.js');
  let current = 0;
  const worker = await createWorker('eng', 1, {
    logger: (m: { status: string; progress: number }) => {
      if (m.status === 'recognizing text')
        progress(
          `Reading screenshot ${current + 1} of ${files.length}… ${Math.round(m.progress * 100)}%`
        );
    },
  });
  try {
    const texts: string[] = [];
    for (current = 0; current < files.length; current++) {
      progress(`Reading screenshot ${current + 1} of ${files.length}…`);
      const { data } = await worker.recognize(files[current]);
      texts.push(data.text || '');
    }
    return texts;
  } finally {
    await worker.terminate().catch(() => {});
  }
}

export function ScreenshotImport({ close }: { close: () => void }) {
  const {
    accounts,
    methods,
    categories,
    payees,
    smsMappings,
    transactions,
    applyChanges,
    toast,
    setManageTab,
  } = useStore();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [unread, setUnread] = useState(0);

  const openMethods = useMemo(() => methods.filter((m) => m.is_active), [methods]);

  // Category learned from the payee's history (or the SMS sender name), else "Uncategorized".
  const pickCategory = (payee: string, party: string, type: TxType) =>
    suggestCategory(transactions, categories, payee, type) ||
    suggestCategory(transactions, categories, party, type) ||
    defaultCategoryId(categories);

  const start = async (files: File[]) => {
    if (!files.length) return;
    setErr('');
    setRows(null);
    try {
      const texts = await readImages(files, setBusy);
      const parsed = mergeParsed(texts.map(parseSmsText));
      setUnread(texts.filter((t) => !parseSmsText(t).length).length);
      setRows(
        parsed.map((msg, i) => {
          const hit = matchMapping(msg, smsMappings, accounts, methods);
          const accountId = hit?.target.accountId || '';
          const dup = findDuplicate(
            { type: msg.type, amountMinor: msg.amountMinor, occurredAt: msg.occurredAt, accountId },
            transactions
          );
          const payee = matchPayee(msg.party, payees);
          const cat = pickCategory(payee, msg.party, msg.type);
          return {
            key: `${i}-${msg.amountMinor}-${msg.occurredAt}`,
            msg,
            include: !dup && !needsCheck(msg),
            type: msg.type,
            amount: toInput(msg.amountMinor),
            date: msg.occurredAt ? toLocalInput(msg.occurredAt) : dtLocalNow(),
            accountId,
            methodId: hit?.target.methodId || '',
            categoryId: cat,
            catPicked: false,
            description: msg.party,
            payee,
            note: '',
            status: 'cleared',
            ruleId: hit?.mapping.id ?? null,
            remember: !hit && !!(msg.bank || msg.last4),
            rememberAs: 'method',
            expanded: !hit?.target.methodId || !cat || needsCheck(msg),
          };
        })
      );
    } catch (e) {
      setErr(
        e instanceof Error
          ? `Couldn't read the screenshot: ${e.message}`
          : "Couldn't read the screenshot"
      );
    } finally {
      setBusy('');
    }
  };

  const update = (key: string, patch: Partial<Row>) =>
    setRows((cur) => {
      if (!cur) return cur;
      const row = cur.find((r) => r.key === key);
      if (!row) return cur;
      // Choosing where an unmatched card goes fills in the other rows for the same card.
      const spread = !row.ruleId && (patch.accountId !== undefined || patch.methodId !== undefined);
      return cur.map((r) => {
        if (r.key === key) {
          const next = { ...r, ...patch };
          if (
            !next.catPicked &&
            patch.categoryId === undefined &&
            (patch.payee !== undefined || patch.type !== undefined)
          )
            next.categoryId = pickCategory(next.payee, next.msg.party, next.type);
          return next;
        }
        if (
          spread &&
          !r.ruleId &&
          cardKey(r.msg) === cardKey(row.msg) &&
          (r.msg.bank || r.msg.last4) &&
          (!r.accountId || r.accountId === row.accountId)
        ) {
          const accountId = patch.accountId ?? row.accountId;
          return {
            ...r,
            accountId,
            methodId: patch.methodId ?? (patch.accountId !== undefined ? '' : r.methodId),
          };
        }
        return r;
      });
    });

  const problems = (r: Row): string[] => {
    const p: string[] = [];
    const amt = parse(r.amount);
    if (!amt || amt <= 0) p.push('amount');
    if (!r.accountId) p.push('account');
    if (!r.methodId) p.push('payment method');
    const cat = categories.find((c) => c.id === r.categoryId);
    if (!cat || (cat.kind !== 'both' && cat.kind !== r.type)) p.push('category');
    return p;
  };

  const duplicateOf = (r: Row) => {
    const amt = parse(r.amount);
    return amt
      ? findDuplicate(
          { type: r.type, amountMinor: amt, occurredAt: toIso(r.date), accountId: r.accountId },
          transactions
        )
      : null;
  };

  const chosen = rows?.filter((r) => r.include) || [];
  const blocked = chosen.some((r) => problems(r).length);

  /**
   * Save the given rows (and any "remember" rules for their cards). "Save all"
   * closes the dialog; saving one row closes it only when nothing is left.
   */
  const saveRows = async (list: Row[], all: boolean) => {
    if (!rows || !list.length) return;
    setErr('');
    setBusy(all ? 'Saving…' : `saving:${list[0].key}`);
    let saved = 0;
    let rulesAdded = 0;
    try {
      // Rules first (one per card), so the next import fills these in by itself.
      const done = new Set<string>();
      for (const r of list) {
        if (!r.remember || r.ruleId || done.has(cardKey(r.msg))) continue;
        done.add(cardKey(r.msg));
        const rule = await api.saveSmsMapping(null, {
          matchText: r.msg.bank,
          last4: r.msg.last4,
          ...(r.rememberAs === 'method' ? { methodId: r.methodId } : { accountId: r.accountId }),
        });
        rulesAdded++;
        // Rows of the same card still on screen are now covered by this rule.
        setRows(
          (cur) =>
            cur &&
            cur.map((x) =>
              !x.ruleId && cardKey(x.msg) === cardKey(r.msg) ? { ...x, ruleId: rule.id } : x
            )
        );
      }
      for (const r of list) {
        const res = await api.createTransaction({
          type: r.type,
          amount: (parse(r.amount) || 0) / 100,
          accountId: r.accountId,
          methodId: r.methodId,
          categoryId: r.categoryId,
          occurredAt: toIso(r.date),
          description: r.description.trim(),
          payee: r.payee.trim(),
          note: r.note.trim(),
          status: r.status,
        });
        applyChanges(res, r.description.trim());
        saved++;
        setRows((cur) => cur && cur.filter((x) => x.key !== r.key));
      }
      if (rulesAdded) applyChanges({ masterChanged: true });
      toast(`Saved ${saved} transaction${saved === 1 ? '' : 's'}`);
      setBusy('');
      if (all || rows.length === list.length) close();
    } catch (e) {
      if (rulesAdded) applyChanges({ masterChanged: true });
      setErr(
        `${saved ? `Saved ${saved}, then stopped: ` : ''}${e instanceof Error ? e.message : 'Unable to save'}`
      );
      setBusy('');
    }
  };

  const discard = (key: string) => {
    if (!rows) return;
    if (rows.length === 1) return close();
    setRows(rows.filter((x) => x.key !== key));
  };

  if (!accounts.length) return <div className="empty">Create an account first.</div>;

  return (
    <div className="scanimport">
      <Err msg={err} />
      {rows === null && (
        <div className="scanpick">
          <p>
            Pick screenshots of your bank SMS. They are read on this device; nothing is uploaded
            until you save.
          </p>
          <label className={`primary scanbtn${busy ? ' disabled' : ''}`}>
            {busy || 'Choose screenshots'}
            <input
              type="file"
              accept="image/*"
              multiple
              hidden
              disabled={!!busy}
              onChange={(e) => {
                const files = Array.from(e.target.files || []);
                e.target.value = '';
                start(files);
              }}
            />
          </label>
        </div>
      )}

      {rows !== null && !rows.length && (
        <div className="empty">
          No bank messages found in {unread > 1 ? 'these screenshots' : 'this screenshot'}.
          <button className="outline" onClick={() => setRows(null)}>
            Try other screenshots
          </button>
        </div>
      )}

      {rows !== null && rows.length > 0 && (
        <>
          <p className="scanhint">
            {rows.length} message{rows.length === 1 ? '' : 's'} found. Tick the ones to add and
            check the details.
            {unread ? ` ${unread} screenshot(s) had no readable message.` : ''}{' '}
            <button
              type="button"
              className="link"
              onClick={() => {
                close();
                setManageTab('mappings');
              }}
            >
              Bank SMS rules
            </button>
          </p>
          <datalist id="scan-payees">
            {payees.map((p) => (
              <option key={p.id} value={p.name} />
            ))}
          </datalist>
          {rows.map((r) => {
            const p = problems(r);
            const dup = duplicateOf(r);
            const accMethods = openMethods.filter((m) => m.account_id === r.accountId);
            const showForm = r.expanded || p.length > 0;
            return (
              <div className={`scanrow${r.include ? '' : ' off'}`} key={r.key}>
                <label className="scaninclude">
                  <input
                    type="checkbox"
                    checked={r.include}
                    onChange={(e) => update(r.key, { include: e.target.checked })}
                  />
                  <b>
                    {r.type === 'income' ? '+' : '−'}
                    {money(parse(r.amount) || 0)}
                  </b>
                  <span>
                    {r.description.trim() || 'No description'} · {fmtDateTime(toIso(r.date))}
                  </span>
                </label>
                {dup && (
                  <div className="warn">
                    Possible duplicate of “{dup.description || dup.payee_name || 'a transaction'}”,{' '}
                    {money(dup.amount_minor)} on {fmtDateTime(dup.occurred_at)}.
                  </div>
                )}
                {checks(r.msg).map((c) => (
                  <div className="warn" key={c}>
                    {c}
                  </div>
                ))}
                <details className="scanraw">
                  <summary>Message text</summary>
                  <p>{r.msg.raw}</p>
                </details>
                {r.include && !showForm && (
                  <div className="scansummary">
                    <span>
                      {methods.find((m) => m.id === r.methodId)?.name} ·{' '}
                      {accounts.find((a) => a.id === r.accountId)?.name} ·{' '}
                      {categoryDisplayName(categories, r.categoryId)}
                      {r.payee.trim() ? ` · ${r.payee.trim()}` : ''}
                      {r.status === 'uncleared' ? ' · Uncleared' : ''}
                    </span>
                    <button
                      type="button"
                      className="link"
                      onClick={() => update(r.key, { expanded: true })}
                    >
                      Edit
                    </button>
                  </div>
                )}
                {r.include && showForm && (
                  <div className="formgrid">
                    <Field label="Type">
                      <select
                        value={r.type}
                        onChange={(e) => update(r.key, { type: e.target.value as TxType })}
                      >
                        <option value="expense">Expense</option>
                        <option value="income">Income</option>
                      </select>
                    </Field>
                    <Field label="Amount *">
                      <input
                        inputMode="decimal"
                        value={r.amount}
                        onChange={(e) => update(r.key, { amount: e.target.value })}
                      />
                    </Field>
                    <DateTimeField
                      label="Date & time"
                      value={r.date}
                      onChange={(v) => update(r.key, { date: v })}
                    />
                    <Field label="Account *">
                      <select
                        value={r.accountId}
                        onChange={(e) => {
                          const own = openMethods.filter((m) => m.account_id === e.target.value);
                          update(r.key, {
                            accountId: e.target.value,
                            methodId: own.length === 1 ? own[0].id : '',
                          });
                        }}
                      >
                        <option value="" disabled>
                          Select account
                        </option>
                        {accounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Payment method *">
                      <select
                        value={r.methodId}
                        disabled={!r.accountId}
                        onChange={(e) => update(r.key, { methodId: e.target.value })}
                      >
                        <option value="" disabled>
                          {r.accountId ? 'Select method' : 'Select account first'}
                        </option>
                        {accMethods.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    <Field label="Payee / payer">
                      <input
                        value={r.payee}
                        list="scan-payees"
                        placeholder={r.msg.party ? `e.g. ${r.msg.party}` : 'Optional'}
                        onChange={(e) => update(r.key, { payee: e.target.value })}
                      />
                    </Field>
                    <CategoryPicker
                      required
                      categories={categories.filter((c) => c.kind === 'both' || c.kind === r.type)}
                      value={r.categoryId}
                      onChange={(id) => update(r.key, { categoryId: id, catPicked: true })}
                    />
                    <Field label="Description">
                      <input
                        value={r.description}
                        onChange={(e) => update(r.key, { description: e.target.value })}
                      />
                    </Field>
                    <Field label="Note">
                      <input
                        value={r.note}
                        placeholder="Optional note"
                        onChange={(e) => update(r.key, { note: e.target.value })}
                      />
                    </Field>
                    <Field label="Status">
                      <select
                        value={r.status}
                        onChange={(e) => update(r.key, { status: e.target.value as TxStatus })}
                      >
                        <option value="cleared">Cleared</option>
                        <option value="uncleared">Uncleared</option>
                      </select>
                    </Field>
                  </div>
                )}
                {r.include && showForm && !r.ruleId && (r.msg.bank || r.msg.last4) && (
                  <div className="scanremember">
                    <label>
                      <input
                        type="checkbox"
                        checked={r.remember}
                        onChange={(e) => update(r.key, { remember: e.target.checked })}
                      />
                      Remember for {ruleLabel({ match_text: r.msg.bank, last4: r.msg.last4 })}
                    </label>
                    {r.remember && (
                      <select
                        value={r.rememberAs}
                        onChange={(e) =>
                          update(r.key, { rememberAs: e.target.value as Row['rememberAs'] })
                        }
                      >
                        <option value="method">as this payment method</option>
                        <option value="account">as this account only</option>
                      </select>
                    )}
                  </div>
                )}
                {r.include && p.length > 0 && (
                  <div className="error">Choose the {p.join(', ')}.</div>
                )}
                <div className="scanrowactions">
                  <button
                    type="button"
                    className="outline"
                    disabled={!!busy}
                    onClick={() => discard(r.key)}
                  >
                    Discard
                  </button>
                  {r.include && (
                    <button
                      type="button"
                      className="primary"
                      disabled={!!busy || p.length > 0}
                      onClick={() => saveRows([r], false)}
                    >
                      {busy === `saving:${r.key}` ? 'Saving…' : 'Save'}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
          <div className="detailactions scanactions">
            <button
              type="button"
              className="outline"
              onClick={() => setRows(null)}
              disabled={!!busy}
            >
              Start over
            </button>
            <button
              type="button"
              className="primary"
              onClick={() => saveRows(chosen, true)}
              disabled={!!busy || !chosen.length || blocked}
            >
              {busy === 'Saving…'
                ? busy
                : `Save ${chosen.length} transaction${chosen.length === 1 ? '' : 's'}`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
