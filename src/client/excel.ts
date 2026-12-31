import type { SheetData } from 'write-excel-file/browser';
import { fileStamp, IST_OFFSET_MS } from '../shared/period';
import type { Category, TxView } from '../shared/types';

const COLUMNS: [name: string, width: number][] = [
  ['Date', 18],
  ['Type', 10],
  ['Amount', 15],
  ['Category', 20],
  ['Subcategory', 20],
  ['Description', 34],
  ['Payee/Payer', 24],
  ['Account', 18],
  ['Payment Method', 20],
  ['Status', 11],
  ['Tags', 18],
  ['Note', 34],
];

const text = (value: string | null | undefined) => (value ? { value, type: String } : null);

function typeOf(t: TxView): string {
  if (t.transfer_id) return 'Transfer';
  if (t.refunds_transaction_id) return 'Refund';
  return t.transaction_type === 'income' ? 'Income' : 'Expense';
}

/**
 * Header plus one row per transaction, in the order given. Dates and amounts are
 * real Excel values; money out is negative, so the Amount column adds up to the
 * net shown on Activity. Everything else is typed as text, so a description such
 * as "=1+1" is never run as a formula.
 */
export function transactionsToSheet(transactions: TxView[], categories: Category[]): SheetData {
  const byId = new Map(categories.map((c) => [c.id, c]));
  return [
    COLUMNS.map(([value]) => ({
      value,
      fontWeight: 'bold' as const,
      align: value === 'Amount' ? ('right' as const) : undefined,
    })),
    ...transactions.map((t) => {
      const category = t.category_id ? byId.get(t.category_id) : undefined;
      const parent = category?.parent_id ? byId.get(category.parent_id) : undefined;
      const name = category?.name ?? t.category_name;
      return [
        {
          // Excel dates have no time zone; shift so the cell reads as IST, like the app.
          value: new Date(Date.parse(t.occurred_at) + IST_OFFSET_MS),
          type: Date,
          format: 'dd-mm-yyyy hh:mm',
        },
        text(typeOf(t)),
        {
          value: (t.transaction_type === 'income' ? t.amount_minor : -t.amount_minor) / 100,
          type: Number,
          format: '#,##0.00',
        },
        text(t.transfer_id ? 'Transfer' : parent?.name || name || 'Uncategorized'),
        text(parent && !t.transfer_id ? name : ''),
        text(t.description),
        text(t.transfer_id ? t.transfer_counterpart_account_name : t.payee_name),
        text(t.account_name),
        text(t.payment_method_name),
        text(t.status === 'cleared' ? 'Cleared' : 'Uncleared'),
        text((t.tags || []).join(', ')),
        text(t.note),
      ];
    }),
  ];
}

/** Build the .xlsx file for the given transactions. */
export async function buildExcel(transactions: TxView[], categories: Category[]): Promise<Blob> {
  // Loaded on demand: nothing else needs the Excel writer.
  const { default: writeXlsxFile } = await import('write-excel-file/browser');
  const data = transactionsToSheet(transactions, categories);
  return writeXlsxFile(data, {
    sheet: 'Transactions',
    columns: COLUMNS.map(([, width]) => ({ width })),
    stickyRowsCount: 1,
    // `autoFilter: true` throws for row data; the range has to be spelled out.
    autoFilter: {
      from: { row: 1, column: 1 },
      to: { row: data.length, column: COLUMNS.length },
    },
  }).toBlob();
}

/** Download the given transactions as an .xlsx file. */
export async function exportExcel(transactions: TxView[], categories: Category[]): Promise<void> {
  const url = URL.createObjectURL(await buildExcel(transactions, categories));
  const a = document.createElement('a');
  a.href = url;
  a.download = `expenses-${fileStamp()}.xlsx`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
