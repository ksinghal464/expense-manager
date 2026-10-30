import { signedMoney, fmtDateTime, money, avatarLetter, categoryDisplayName } from './lib';
import type { TxView, Category } from '../shared/types';

export function TxRow({
  t,
  categories,
  onClick,
  onOpenRef,
  balance,
  balanceLabel,
}: {
  t: TxView;
  categories: Category[];
  onClick: () => void;
  onOpenRef?: (id: string) => void;
  balance?: number;
  balanceLabel?: string;
}) {
  const isIncome = t.transaction_type === 'income';
  const isRefund = !!t.refunds_transaction_id;
  const isTransfer = !!t.transfer_id;
  const hasRefunds = !isRefund && (t.refunded_minor || 0) > 0;
  const categoryLabel = categoryDisplayName(categories, t.category_id, t.category_name);
  // The payee is the title when there's no description; don't repeat it below.
  const showPayee = !!t.payee_name && !!t.description;
  return (
    <button
      className={`tx${isRefund ? ' refund' : ''}${isTransfer ? ' transfer' : ''}${isIncome && !isRefund && !isTransfer ? ' income' : ''}`}
      onClick={onClick}
    >
      <div className="avatar">{avatarLetter(t.description, t.payee_name, t.category_name)}</div>
      <div className="txmain">
        <strong>{t.description || t.payee_name || ''}</strong>
        <span>
          {isTransfer
            ? isIncome
              ? `⇄ Transfer from ${t.transfer_counterpart_account_name || 'another account'}`
              : `⇄ Transfer to ${t.transfer_counterpart_account_name || 'another account'}`
            : categoryLabel}
          {!isTransfer && showPayee ? ` · ${t.payee_name}` : ''}
          {!isTransfer && t.is_split_parent ? ' · Split' : ''}
        </span>
        {t.note && <span className="txnote">📝 {t.note}</span>}
        {isRefund && t.refunds_transaction_id && (
          <span
            className={`txreflink${onOpenRef ? ' clickable' : ''}`}
            onClick={
              onOpenRef
                ? (e) => {
                    e.stopPropagation();
                    onOpenRef(t.refunds_transaction_id!);
                  }
                : undefined
            }
          >
            ↩ Refund of {t.refund_of_description || 'expense'}
            {t.refund_of_amount_minor != null ? ` (${money(t.refund_of_amount_minor)})` : ''}
            {t.refund_of_occurred_at ? ` · ${fmtDateTime(t.refund_of_occurred_at)}` : ''}
            {t.refund_siblings_total != null && t.refund_of_amount_minor != null
              ? ` · ${money(t.refund_siblings_total)} of ${money(t.refund_of_amount_minor)} refunded so far`
              : ''}
          </span>
        )}
        {hasRefunds && (
          <span className="txrefbadge">
            ↩ Refunded {money(t.refunded_minor || 0)} · Net{' '}
            {money(t.amount_minor - (t.refunded_minor || 0))}
          </span>
        )}
        <small>
          {fmtDateTime(t.occurred_at)} · {t.account_name}
          {t.payment_method_name ? ` · ${t.payment_method_name}` : ''}
        </small>
        {(t.status === 'uncleared' || (t.tags && t.tags.length > 0)) && (
          <span className="txchips">
            {t.status === 'uncleared' && <i className="chip chip-warn">Uncleared</i>}
            {(t.tags || []).map((tag) => (
              <i className="chip" key={tag}>
                #{tag}
              </i>
            ))}
          </span>
        )}
      </div>
      <div className="txamountcol">
        <b className={isTransfer ? 'transferamt' : isIncome ? 'positive' : ''}>
          {signedMoney(t.amount_minor, t.transaction_type)}
        </b>
        {balance !== undefined && (
          <small>
            {balanceLabel || 'Bal'} {money(balance)}
          </small>
        )}
      </div>
    </button>
  );
}
