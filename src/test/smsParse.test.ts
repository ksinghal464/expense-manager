import { describe, expect, it } from 'vitest';
import { parseSmsText } from '../shared/smsParse';

// Text roughly as OCR returns it for the Yes Bank screenshot: wrapped lines,
// UI noise around the bubbles, and a message cut off at the bottom.
const SCREEN = `17:40 43.0 Vo LTE 26%
Yes Bank
IMT 21:37
Nov 23, Mon
Nov 24, Tue
INR 140.00 spent on YES BANK Card
X7846 @UPI_DHIRENDRA KUMAR
24-11-2026 08:51:26 am. Avl Lmt INR
386,444.44. SMS BLKCC 7846 to
9840909000 if not you
SIM1 SIM1 08:51
INR 1,360.00 spent on YES BANK
Card X7846 @UPI_JAI LAXMI
MEDICAL 24-11-2026 10:54:29
am. Avl Lmt INR 385,084.44. SMS
BLKCC 7846 to 9840909000 if not
you
SIM1 SIM1 10:54
INR 55.00 spent on YES BANK Card
X7846 @UPI_MR AJAY TANWANI
24-11-2026 11:08:26 am. Avl Lmt INR
385,029.44. SMS BLKCC 7846 to
9840909000 if not you
SIM1 SIM1 11:08
INR 150.00 spent on YES BANK
Card X7846 @UPI_BHANJI BHAI
24-11-2026 12:19:32 pm. Avl Lmt INR
384,879.44. SMS BLKCC 7846 to
98409O9OOO if not you`;

// IST wall-clock -> UTC ISO
const ist = (s: string) => new Date(Date.parse(`${s}+05:30`)).toISOString();

describe('parseSmsText', () => {
  it('reads every Yes Bank card message from a screenshot', () => {
    const r = parseSmsText(SCREEN);
    expect(r.map(({ raw, typeGuessed, dateFrom, timeFound, ...x }) => x)).toEqual([
      {
        amountMinor: 14000,
        type: 'expense',
        occurredAt: ist('2026-11-24T08:51:26'),
        last4: '7846',
        bank: 'YES BANK',
        party: 'Dhirendra Kumar',
      },
      {
        amountMinor: 136000,
        type: 'expense',
        occurredAt: ist('2026-11-24T10:54:29'),
        last4: '7846',
        bank: 'YES BANK',
        party: 'Jai Laxmi Medical',
      },
      {
        amountMinor: 5500,
        type: 'expense',
        occurredAt: ist('2026-11-24T11:08:26'),
        last4: '7846',
        bank: 'YES BANK',
        party: 'Mr Ajay Tanwani',
      },
      {
        amountMinor: 15000,
        type: 'expense',
        occurredAt: ist('2026-11-24T12:19:32'),
        last4: '7846',
        bank: 'YES BANK',
        party: 'Bhanji Bhai',
      },
    ]);
    expect(r[0].raw).toContain('X7846');
    expect(r[0].raw).not.toContain('SIM1');
    expect(r.every((m) => !m.typeGuessed && m.dateFrom === 'message' && m.timeFound)).toBe(true);
  });

  it('handles 12 am / 12 pm and a misread O in the amount', () => {
    const [a, b] = parseSmsText(
      'INR 1,2O0.5O spent on YES BANK Card X7846 @UPI_A 01-12-2026 12:05:00 am. ' +
        'INR 10.00 spent on YES BANK Card X7846 @UPI_B 01-12-2026 12:05:00 pm.'
    );
    expect(a.amountMinor).toBe(120050);
    expect(a.occurredAt).toBe(ist('2026-12-01T00:05:00'));
    expect(b.occurredAt).toBe(ist('2026-12-01T12:05:00'));
  });

  it('drops the same message seen twice (overlapping screenshots)', () => {
    const one = 'INR 55.00 spent on YES BANK Card X7846 @UPI_MR AJAY 24-11-2026 11:08:26 am.';
    expect(parseSmsText(`${one}\n${one}`)).toHaveLength(1);
  });

  it('reads credits as income and keeps a message with no date', () => {
    const [m] = parseSmsText('Rs.500.00 credited to your a/c XX1234 by NEFT');
    expect(m).toMatchObject({
      amountMinor: 50000,
      type: 'income',
      occurredAt: null,
      last4: '1234',
    });
  });

  it('rejects impossible dates and ignores text with no message', () => {
    expect(parseSmsText('INR 5 spent on Card X1111 31-02-2026 10:00:00 am')[0].occurredAt).toBe(
      null
    );
    expect(parseSmsText('Avl Lmt INR 385,029.44. nothing here')).toEqual([]);
  });
});

// Common Indian bank SMS wordings (written to match each bank's usual format).
const NOW = Date.parse('2026-11-28T06:00:00.000Z');
const one = (text: string) => {
  const r = parseSmsText(text, NOW);
  expect(r).toHaveLength(1);
  return r[0];
};

describe('parseSmsText: other banks', () => {
  it('SBI Card: no time in the message, so the bubble time is used', () => {
    const m = one(
      `SBI Card Nov 26, Thu Rs.773.69 spent on your SBI Credit Card ending 3899 at ZOMATOCYBS
       on 26/11/26. Trxn. not done by you? Report at https://sbicard.com /Dispute SIM1 SIM1 19:52`
    );
    expect(m).toMatchObject({
      amountMinor: 77369,
      type: 'expense',
      typeGuessed: false,
      occurredAt: ist('2026-11-26T19:52:00'),
      dateFrom: 'message',
      timeFound: true,
      last4: '3899',
      bank: 'SBI',
      party: 'Zomatocybs',
    });
  });

  it('SBI Card without a bubble time keeps the date and flags the time', () => {
    const m = one('Rs.773.69 spent on your SBI Credit Card ending 3899 at ZOMATOCYBS on 26/11/26.');
    expect(m).toMatchObject({ occurredAt: ist('2026-11-26T00:00:00'), timeFound: false });
  });

  it('HDFC UPI: "Sent Rs.X From ... To Y On date"', () => {
    const m = one(
      'Sent Rs.500.00 From HDFC Bank A/C *1234 To SWIGGY On 24/11/26 Ref 432112345678 Not You? Call 18002586161/SMS BLOCK UPI to 7308080808'
    );
    expect(m).toMatchObject({
      amountMinor: 50000,
      type: 'expense',
      occurredAt: ist('2026-11-24T00:00:00'),
      last4: '1234',
      bank: 'HDFC BANK',
      party: 'Swiggy',
    });
  });

  it('HDFC card: year-first date with time', () => {
    const m = one(
      'Rs.1,499.00 spent on HDFC Bank Card x4321 at AMAZON PAY on 2026-11-24:10:15:30. Not you? Call 18002586161'
    );
    expect(m).toMatchObject({
      amountMinor: 149900,
      occurredAt: ist('2026-11-24T10:15:30'),
      last4: '4321',
      party: 'Amazon Pay',
    });
  });

  it('ICICI: "debited for INR", payee is the one credited', () => {
    const m = one(
      'ICICI Bank Acct XX123 debited for INR 2,500.00 on 24-Nov-26; AMAZON credited. UPI:432112345678. Call 18002662 for dispute.'
    );
    expect(m).toMatchObject({
      amountMinor: 250000,
      type: 'expense',
      occurredAt: ist('2026-11-24T00:00:00'),
      last4: '123',
      bank: 'ICICI BANK',
      party: 'Amazon',
    });
  });

  it('Axis: date and time after the card, UPI path holds the payee', () => {
    const m = one(
      'INR 1,234.00 debited A/c no. XX5678 24-11-26, 10:15:30 UPI/P2M/432112345678/ZOMATO LTD Not you? SMS BLOCK 5678 to 919951860002 Axis Bank'
    );
    expect(m).toMatchObject({
      amountMinor: 123400,
      type: 'expense',
      occurredAt: ist('2026-11-24T10:15:30'),
      last4: '5678',
      bank: 'AXIS BANK',
      party: 'Zomato Ltd',
    });
  });

  it('Kotak: "Sent Rs.X from ... to upi-id"', () => {
    const m = one(
      'Sent Rs.250.00 from Kotak Bank AC X9876 to merchant@ybl on 24-11-26.UPI Ref 432112345678. Not you, kotak.com/fraud'
    );
    expect(m).toMatchObject({
      amountMinor: 25000,
      type: 'expense',
      last4: '9876',
      bank: 'KOTAK BANK',
      party: 'merchant@ybl',
    });
  });

  it('SBI account: "debited by" with no currency, payee after "trf to"', () => {
    const m = one(
      'Dear UPI user A/C X1234 debited by 500.00 on date 24Nov26 trf to RAHUL KUMAR Refno 432112345678. If not u? call 1800111109. -SBI'
    );
    expect(m).toMatchObject({
      amountMinor: 50000,
      type: 'expense',
      occurredAt: ist('2026-11-24T00:00:00'),
      last4: '1234',
      bank: 'SBI',
      party: 'Rahul Kumar',
    });
  });

  it('credit with a balance afterwards: income, balance ignored', () => {
    const m = one(
      'Rs.5,000.00 credited to your A/c XX1234 on 24-11-26 by NEFT from RAHUL. Avl Bal Rs.12,345.00'
    );
    expect(m).toMatchObject({ amountMinor: 500000, type: 'income', last4: '1234', party: 'Rahul' });
  });

  it('refund is income', () => {
    const m = one(
      'Refund of Rs.299.00 has been credited to your HDFC Bank Card ending 4321 on 24-11-26'
    );
    expect(m).toMatchObject({ amountMinor: 29900, type: 'income', last4: '4321' });
  });

  it('a balance-only message gives no rows', () => {
    expect(parseSmsText('Your a/c XX1234 Avl Bal is INR 10,000.00 as on 24-11-26', NOW)).toEqual(
      []
    );
    expect(parseSmsText('Available balance: Rs 500.00', NOW)).toEqual([]);
  });

  it('no expense/income word: kept as a guessed expense', () => {
    const m = one('Get Rs.500 off on your next order. T&C apply');
    expect(m).toMatchObject({ amountMinor: 50000, type: 'expense', typeGuessed: true });
  });

  it('message without a date takes the chat date above it and the bubble time', () => {
    const r = parseSmsText(
      `Nov 24, Tue INR 99.00 spent on card X1111 at CAFE SIM1 09:05
       Yesterday Rs.20.00 debited from a/c XX2222 SIM1 08:00 pm`,
      NOW
    );
    expect(r.map((m) => [m.amountMinor, m.occurredAt, m.dateFrom, m.timeFound])).toEqual([
      [9900, ist('2026-11-24T09:05:00'), 'chat', true],
      [2000, ist('2026-11-27T20:00:00'), 'chat', true],
    ]);
  });

  it('several different banks on one screen are split correctly', () => {
    const r = parseSmsText(
      `Rs.773.69 spent on your SBI Credit Card ending 3899 at ZOMATOCYBS on 26/11/26. Trxn. not done by you? Report at https://sbicard.com /Dispute
       Sent Rs.500.00 From HDFC Bank A/C *1234 To SWIGGY On 24/11/26 Ref 432112345678 Not You? Call 18002586161`,
      NOW
    );
    expect(r.map((m) => [m.amountMinor, m.last4, m.party])).toEqual([
      [77369, '3899', 'Zomatocybs'],
      [50000, '1234', 'Swiggy'],
    ]);
  });
});
