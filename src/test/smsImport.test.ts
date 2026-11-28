import { describe, expect, it } from 'vitest';
import {
  defaultCategoryId,
  findDuplicate,
  matchMapping,
  mappingTarget,
  mergeParsed,
  matchPayee,
  ruleLabel,
} from '../client/smsImport';

const acc = (id: string) => ({ id, name: id }) as any;
const pm = (id: string, account_id: string, is_active = 1) =>
  ({ id, account_id, name: id, is_active }) as any;
const rule = (id: string, match_text: string, last4: string, pmId: string | null, accId = null) =>
  ({ id, match_text, last4, payment_method_id: pmId, account_id: accId }) as any;

const accounts = [acc('A1'), acc('A2')];
const methods = [pm('M1', 'A1'), pm('M2', 'A2'), pm('M3', 'A2', 0)];
const yes = { raw: 'INR 140.00 spent on YES BANK Card X7846 @UPI_X', last4: '7846' };

describe('matchMapping', () => {
  it('needs both the bank text and the digits to match', () => {
    const rules = [rule('r1', 'HDFC BANK', '7846', 'M2'), rule('r2', 'yes  bank', '7846', 'M1')];
    expect(matchMapping(yes, rules, accounts, methods)?.mapping.id).toBe('r2');
    expect(matchMapping({ ...yes, last4: '1111' }, rules, accounts, methods)).toBeNull();
  });

  it('prefers the more specific rule, then the oldest', () => {
    const rules = [
      rule('digits', '', '7846', 'M2'),
      rule('both', 'YES BANK', '7846', 'M1'),
      rule('both2', 'YES', '7846', 'M2'),
    ];
    expect(matchMapping(yes, rules, accounts, methods)?.mapping.id).toBe('both');
  });

  it('skips rules whose target is gone and maps account-only rules', () => {
    const rules = [rule('dead', 'YES BANK', '7846', 'Mx'), rule('acct', '', '7846', null, 'A2')];
    // A2 has one open method (M3 is closed), so it is picked.
    expect(matchMapping(yes, rules, accounts, methods)?.target).toEqual({
      accountId: 'A2',
      methodId: 'M2',
    });
    expect(
      mappingTarget(rule('a', '', '1', null, 'A2'), accounts, [...methods, pm('M4', 'A2')])
    ).toEqual({ accountId: 'A2', methodId: '' });
    expect(mappingTarget(rule('a', '', '1', null, 'Ax'), accounts, methods)).toBeNull();
  });
});

describe('findDuplicate', () => {
  const tx = (over: any) =>
    ({
      id: 't',
      transaction_type: 'expense',
      amount_minor: 14000,
      occurred_at: '2026-11-24T03:21:26.000Z',
      account_id: 'A1',
      deleted_at: null,
      ...over,
    }) as any;
  const q = {
    type: 'expense',
    amountMinor: 14000,
    occurredAt: '2026-11-24T03:22:00.000Z',
    accountId: 'A1',
  };

  it('flags the same amount within two minutes on the same account', () => {
    expect(findDuplicate(q, [tx({})])?.id).toBe('t');
    expect(findDuplicate({ ...q, accountId: '' }, [tx({})])?.id).toBe('t');
  });

  it('ignores other amounts, accounts, types and times', () => {
    for (const over of [
      { amount_minor: 14001 },
      { account_id: 'A2' },
      { transaction_type: 'income' },
      { occurred_at: '2026-11-24T03:25:00.000Z' },
    ])
      expect(findDuplicate(q, [tx(over)])).toBeNull();
    expect(findDuplicate({ ...q, occurredAt: null }, [tx({})])).toBeNull();
  });
});

it('mergeParsed drops repeats and cut-off copies', () => {
  const m = (over: any) =>
    ({
      raw: '',
      amountMinor: 15000,
      type: 'expense',
      occurredAt: '2026-11-24T06:49:32.000Z',
      last4: '7846',
      bank: 'YES BANK',
      party: 'Bhanji Bhai',
      ...over,
    }) as any;
  const cut = m({ occurredAt: null, party: 'Bhanji' });
  const other = m({ amountMinor: 5500 });
  expect(
    mergeParsed([
      [m({}), cut],
      [m({}), other],
    ])
  ).toEqual([m({}), other]);
  expect(mergeParsed([[cut]])).toEqual([cut]);
});

it('matchPayee finds a saved payee despite case and titles', () => {
  const payees = [{ name: 'Ajay Tanwani' }, { name: 'Jai Laxmi Medical' }];
  expect(matchPayee('Mr Ajay Tanwani', payees)).toBe('Ajay Tanwani');
  expect(matchPayee('JAI  LAXMI MEDICAL', payees)).toBe('Jai Laxmi Medical');
  expect(matchPayee('Dhirendra Kumar', payees)).toBe('');
  expect(matchPayee('', payees)).toBe('');
});

it('defaultCategoryId and ruleLabel', () => {
  expect(
    defaultCategoryId([
      { id: 'c1', name: 'Food', kind: 'expense', parent_id: null },
      { id: 'c2', name: 'Uncategorized', kind: 'both', parent_id: null },
    ] as any)
  ).toBe('c2');
  expect(defaultCategoryId([])).toBe('');
  expect(ruleLabel({ match_text: 'YES BANK', last4: '7846' })).toBe('YES BANK ••7846');
});
