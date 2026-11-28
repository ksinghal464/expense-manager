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
    expect(r.map(({ raw, ...x }) => x)).toEqual([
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
