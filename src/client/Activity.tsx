import { useDeferredValue, useEffect, useMemo, useState } from 'react';
import { useStore, type ActivityFilter } from './store';
import { api } from './api';
import type { SearchOptions } from './api';
import { useDebounce, categoryRoots, categoryChildren, categoryDisplayName, money } from './lib';
import { Empty } from './ui';
import { IconDownload, IconFilter, IconSearch, IconX } from './icons';
import { TxRow } from './TxRow';
import { exportExcel } from './excel';
import {
  istDateTimeToUTC,
  toISTDate,
  periodStart,
  periodEnd,
  previousPeriodStart,
  daysAgo,
} from '../shared/period';
import { TRANSFER_BUCKET_ID } from '../shared/types';

function toDateInput(iso: string): string {
  return iso ? toISTDate(iso) : '';
}
function fromDateInput(dateStr: string): string {
  return dateStr ? istDateTimeToUTC(dateStr) : '';
}
/** Exclusive upper bound: the ISO instant for the start of the day *after* dateStr. */
function endOfDayIso(dateStr: string): string {
  const d = new Date(istDateTimeToUTC(dateStr));
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString();
}

const DATE_PRESETS: { key: string; label: string; from: () => string; to: () => string | null }[] =
  [
    {
      key: 'week',
      label: 'This week',
      from: () => periodStart('week'),
      to: () => periodEnd('week'),
    },
    {
      key: 'lastweek',
      label: 'Last week',
      from: () => previousPeriodStart('week'),
      to: () => periodStart('week'),
    },
    {
      key: 'month',
      label: 'This month',
      from: () => periodStart('month'),
      to: () => periodEnd('month'),
    },
    {
      key: 'lastmonth',
      label: 'Last month',
      from: () => previousPeriodStart('month'),
      to: () => periodStart('month'),
    },
    { key: 'last30', label: 'Last 30 days', from: () => daysAgo(30), to: () => periodEnd('day') },
    { key: 'ytd', label: 'YTD', from: () => periodStart('year'), to: () => periodEnd('year') },
    { key: 'all', label: 'All time', from: () => '1970-01-01T00:00:00.000Z', to: () => null },
  ];

export function Activity() {
  const {
    transactions,
    historyLoaded,
    accounts,
    methods,
    categories,
    payees,
    tags,
    open,
    route,
    setActivity,
    toast,
  } = useStore();
  // Filters, search and list page live in the URL (see route.ts) so a reload or
  // the back button returns to the same view.
  const af = route.activity;
  const type = af.type || 'all';
  const accountId = af.accountId || '';
  const categoryId = af.categoryId;
  const includeSubcategories = !!af.includeSubcategories;
  const methodId = af.methodId || '';
  const payeeId = af.payeeId || '';
  const status = af.status || '';
  const tag = af.tag || '';
  const from = af.from || '';
  const to = af.to ?? null;
  const filterLabel = af.label || '';
  const showClosed = !!af.closed;
  const closedMethodIds = useMemo(
    () => new Set(methods.filter((m) => !m.is_active).map((m) => m.id)),
    [methods]
  );
  /** Change filters and go back to the first page of results. */
  const setFilter = (patch: Partial<ActivityFilter>) => setActivity({ ...patch, page: undefined });

  // The search box is local so typing stays instant; the URL follows once typing pauses.
  const [query, setQuery] = useState(af.q || '');
  const deferredQuery = useDeferredValue(query);
  const [showFilters, setShowFilters] = useState(false);
  const debounced = useDebounce(query, 180);
  const lastTerm = useMemo(() => debounced.trim().split(/\s+/).pop() || '', [debounced]);
  const [options, setOptions] = useState<SearchOptions | null>(null);
  const [popupOpen, setPopupOpen] = useState(false);

  useEffect(() => {
    const q = debounced.trim();
    if (q !== (route.activity.q || '')) setActivity({ q: q || undefined, page: undefined });
  }, [debounced]); // eslint-disable-line react-hooks/exhaustive-deps

  // server-side search suggestions while typing (based on just the word
  // currently being composed, so accumulating multiple terms still gets
  // relevant suggestions for the latest one instead of matching the whole
  // multi-word string against the backend).
  useEffect(() => {
    if (!lastTerm) {
      setOptions(null);
      return;
    }
    api
      .searchOptions(lastTerm)
      .then(setOptions)
      .catch(() => setOptions(null));
  }, [lastTerm]);

  const clearAllFilters = () =>
    setFilter({
      type: undefined,
      accountId: undefined,
      categoryId: undefined,
      includeSubcategories: undefined,
      methodId: undefined,
      payeeId: undefined,
      status: undefined,
      tag: undefined,
      from: undefined,
      to: undefined,
      label: undefined,
    });

  const accountMethods = useMemo(
    () =>
      methods.filter(
        (m) =>
          (!accountId || m.account_id === accountId) &&
          (m.is_active || showClosed || m.id === methodId)
      ),
    [methods, accountId, showClosed, methodId]
  );
  const roots = categoryRoots(categories);

  const filtered = useMemo(() => {
    const terms = deferredQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let list = transactions;
    if (type === 'expense') {
      // Refunds net against expense (see rangeStats in aggregate.ts), so include
      // them here too so this list's total matches the dashboard's expense widget.
      // Transfer legs (the source-account side) count as real expense too.
      list = list.filter((t) => t.transaction_type === 'expense' || !!t.refunds_transaction_id);
    } else if (type === 'income') {
      // Refunds are excluded from "income" everywhere (dashboard + here) so
      // they never get confused with real income. Transfer legs (the
      // destination-account side) count as real income.
      list = list.filter((t) => t.transaction_type === 'income' && !t.refunds_transaction_id);
    }
    if (accountId) list = list.filter((t) => t.account_id === accountId);
    if (categoryId === TRANSFER_BUCKET_ID) list = list.filter((t) => !!t.transfer_id);
    else if (categoryId && includeSubcategories) {
      // Main category + every subcategory under it (dashboard group drill-through).
      const ids = new Set([
        categoryId,
        ...categories.filter((c) => c.parent_id === categoryId).map((c) => c.id),
      ]);
      list = list.filter((t) => !!t.category_id && ids.has(t.category_id));
    } else if (categoryId !== undefined)
      list = list.filter((t) => (t.category_id || null) === categoryId);
    if (methodId) list = list.filter((t) => t.payment_method_id === methodId);
    if (payeeId === TRANSFER_BUCKET_ID) list = list.filter((t) => !!t.transfer_id);
    else if (payeeId) list = list.filter((t) => t.payee_id === payeeId);
    if (status) list = list.filter((t) => t.status === status);
    if (tag) list = list.filter((t) => (t.tags || []).includes(tag));
    if (from) list = list.filter((t) => t.occurred_at >= from);
    if (to) list = list.filter((t) => t.occurred_at < to);
    if (!terms.length) return list;
    // Every space-separated term must appear somewhere (AND, not one
    // contiguous phrase) so clicking multiple suggestions — e.g. a category
    // then a payment method — narrows down instead of requiring an exact
    // combined phrase match.
    return list.filter((t) => {
      const haystack = [
        t.description,
        t.note,
        t.category_name,
        t.account_name,
        t.payment_method_name,
        t.payee_name,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }, [
    transactions,
    deferredQuery,
    type,
    accountId,
    categoryId,
    includeSubcategories,
    categories,
    methodId,
    payeeId,
    status,
    tag,
    from,
    to,
  ]);

  // Whether the current selection narrows *within* an account's own
  // history — i.e. excludes some of that account's real transactions from
  // view (a text search, the expense/income toggle, a category/payee/
  // method/status/tag, or a date range). Picking one specific account via
  // the "Viewing" scope selector does NOT count: with nothing else
  // narrowing, every one of that account's transactions is still included,
  // so its real opening-balance-based balance is still meaningful — only
  // once something else also trims the list does a "balance" stop making
  // sense and a from-zero "net of this selection" take over instead.
  const narrowsWithinAccount = Boolean(
    deferredQuery.trim() ||
    type !== 'all' ||
    categoryId !== undefined ||
    methodId ||
    payeeId ||
    status ||
    tag ||
    from ||
    to
  );

  // Running balance shown per row, plus one combined total for the whole
  // current view. `filtered` already reflects every active filter
  // (including which account(s) are in scope), so it's always the right
  // source: if the only filter is "one account", filtered already contains
  // that account's complete history, so summing from its opening balance is
  // still correct. The running total per account only resets to zero once
  // something narrows *within* an account's own transactions (see
  // narrowsWithinAccount above), since then it no longer represents a real,
  // complete balance for that account.
  const { balanceById, overallBalance } = useMemo(() => {
    const openingByAccount = new Map(accounts.map((a) => [a.id, a.opening_balance_minor]));
    const byAccount = new Map<string, typeof transactions>();
    for (const t of filtered) {
      const arr = byAccount.get(t.account_id) || [];
      arr.push(t);
      byAccount.set(t.account_id, arr);
    }
    const map: Record<string, number> = {};
    let overall = 0;
    for (const [accId, txs] of byAccount) {
      const asc = [...txs].sort(
        (a, b) =>
          a.occurred_at.localeCompare(b.occurred_at) || a.created_at.localeCompare(b.created_at)
      );
      let running = narrowsWithinAccount ? 0 : (openingByAccount.get(accId) ?? 0);
      for (const t of asc) {
        running += t.transaction_type === 'income' ? t.amount_minor : -t.amount_minor;
        map[t.id] = running;
      }
      overall += running;
    }
    return { balanceById: map, overallBalance: overall };
  }, [filtered, narrowsWithinAccount, accounts]);

  // Rows on closed cards are hidden unless asked for (or that card is filtered on).
  // Balances above still include them: the money really moved.
  const visible = useMemo(
    () =>
      showClosed || methodId || !closedMethodIds.size
        ? filtered
        : filtered.filter((t) => !t.payment_method_id || !closedMethodIds.has(t.payment_method_id)),
    [filtered, showClosed, methodId, closedMethodIds]
  );
  const hiddenClosed = filtered.length - visible.length;

  // Exports exactly the entries counted above the list, across all its pages.
  const [exporting, setExporting] = useState(false);
  const doExport = async () => {
    setExporting(true);
    try {
      await exportExcel(visible, categories);
      toast(`Exported ${visible.length} ${visible.length === 1 ? 'entry' : 'entries'}`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Export failed');
    } finally {
      setExporting(false);
    }
  };

  // Limit DOM work only; balances and totals above still use every matching row.
  const pageCount = Math.max(1, Math.ceil(visible.length / 50));
  const listPage = Math.min(af.page || 0, pageCount - 1);
  const setListPage = (p: number) => setActivity({ page: p || undefined });

  // Each group also carries a short singular tag (shown on every suggestion
  // button) so identical values from different fields — e.g. a "Other"
  // category, payment method, and payee all existing at once — are still
  // easy to tell apart in the popup instead of showing three unlabeled
  // "Other" buttons in a row.
  //
  // Subcategories are additionally shown as "Parent › Child" (categories.ts
  // has no unique-name guarantee across parents, and even when unique it's
  // still hard to tell a subcategory apart from an unrelated top-level one
  // with a similar name at a glance). Only the display text gets the
  // parent prefix — `value` stays just the category's own name, since
  // that's what actually gets matched against transactions' category_name.
  const groups: [string, string, { display: string; value: string }[]][] = options
    ? [
        [
          'Descriptions',
          'Description',
          (options.descriptions || []).map((x) => ({ display: x.value, value: x.value })),
        ],
        [
          'Categories',
          'Category',
          (options.categories || []).map((x) => ({
            display: categoryDisplayName(categories, x.id, x.name),
            value: x.name,
          })),
        ],
        [
          'Payment methods',
          'Method',
          (options.methods || []).map((x) => ({ display: x.name, value: x.name })),
        ],
        [
          'Accounts',
          'Account',
          (options.accounts || []).map((x) => ({ display: x.name, value: x.name })),
        ],
        [
          'Payees',
          'Payee',
          (options.payees || []).map((x) => ({ display: x.name, value: x.name })),
        ],
        ['Tags', 'Tag', (options.tags || []).map((x) => ({ display: x.name, value: x.name }))],
      ]
    : [];

  const advancedFilterCount = [
    categoryId !== undefined,
    methodId,
    payeeId,
    status,
    tag,
    from,
    to,
  ].filter(Boolean).length;
  const anyFilterActive = Boolean(accountId) || advancedFilterCount > 0;
  const hasDrillFilter = Boolean(filterLabel && anyFilterActive);

  return (
    <main>
      <div className="accountscope">
        <span>Viewing</span>
        <select
          value={accountId}
          onChange={(e) => setFilter({ accountId: e.target.value || undefined })}
        >
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>

      <div className="searchwrap">
        <div className="search">
          <span>
            <IconSearch size={18} />
          </span>
          <input
            autoComplete="off"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPopupOpen(true);
            }}
            onFocus={() => setPopupOpen(true)}
            onBlur={() => window.setTimeout(() => setPopupOpen(false), 150)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') setPopupOpen(false);
            }}
            placeholder="Search anything…"
          />
          <button
            aria-label="Clear search"
            title="Clear search"
            onClick={() => {
              setQuery('');
              setPopupOpen(false);
            }}
          >
            <IconX size={18} />
          </button>
        </div>
        {options && query.trim() && popupOpen && (
          <div className="searchpopup">
            {groups.map(([label, tag, vals]) =>
              vals.length ? (
                <div key={label}>
                  <label>{label}</label>
                  {vals.slice(0, 8).map(({ display, value: v }) => (
                    <button
                      key={display}
                      onClick={() => {
                        const terms = query
                          .split(/\s+/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        const vLower = v.toLowerCase();
                        // Replace the in-progress partial word these
                        // suggestions were fetched for (e.g. "sam") with the
                        // selected full value ("Samay Raina") instead of
                        // appending alongside it — otherwise the box would
                        // read "sam Samay Raina" instead of "Samay Raina".
                        if (
                          terms.length &&
                          vLower.startsWith(terms[terms.length - 1].toLowerCase())
                        ) {
                          terms.pop();
                        }
                        if (!terms.some((t) => t.toLowerCase() === vLower)) terms.push(v);
                        setQuery(terms.join(' ') + ' ');
                        setPopupOpen(false);
                      }}
                    >
                      {display}
                      <span>{tag}</span>
                    </button>
                  ))}
                </div>
              ) : null
            )}
            {groups.every(([, , v]) => !v.length) && (
              <div className="popupempty">No matching saved values</div>
            )}
          </div>
        )}
      </div>

      {hasDrillFilter && (
        <div className="filterchip">
          <span>Filtered: {filterLabel}</span>
          <button className="outline" onClick={clearAllFilters}>
            Clear filter
          </button>
        </div>
      )}

      <div className="filterline">
        <span>
          {historyLoaded ? (
            <>
              {visible.length} entries · {narrowsWithinAccount ? 'Net' : 'Balance'}{' '}
              <b className={overallBalance >= 0 ? 'positive' : ''}>{money(overallBalance)}</b>
            </>
          ) : (
            'Loading all entries…'
          )}
        </span>
        <div className="filtertools">
          <div className="segmented small">
            {(
              [
                ['all', 'All'],
                ['expense', 'Expense'],
                ['income', 'Income'],
              ] as const
            ).map(([id, l]) => (
              <button
                key={id}
                className={type === id ? 'selected' : ''}
                onClick={() => setFilter({ type: id === 'all' ? undefined : id })}
              >
                {l}
              </button>
            ))}
          </div>
          {(closedMethodIds.size > 0 || showClosed) && (
            <button
              className={`outline filtersbtn${showClosed ? ' active' : ''}`}
              aria-pressed={showClosed}
              title={
                showClosed
                  ? 'Hide transactions on closed cards'
                  : `Show transactions on closed cards${hiddenClosed ? ` (${hiddenClosed} hidden)` : ''}`
              }
              onClick={() =>
                setActivity({ closed: showClosed ? undefined : true, page: undefined })
              }
            >
              {showClosed ? 'Closed cards: shown' : 'Closed cards: hidden'}
            </button>
          )}
          <button
            className={`outline filtersbtn${advancedFilterCount ? ' active' : ''}`}
            onClick={() => setShowFilters((v) => !v)}
          >
            <IconFilter size={14} /> Filters{advancedFilterCount ? ` (${advancedFilterCount})` : ''}
          </button>
          <button
            className="outline filtersbtn"
            title="Download the entries shown here as an Excel file"
            onClick={doExport}
            disabled={exporting || !historyLoaded || !visible.length}
          >
            <IconDownload size={14} /> {exporting ? 'Exporting…' : 'Export'}
          </button>
        </div>
      </div>

      {showFilters && (
        <section className="card filterpanel">
          <div className="datepresets">
            {DATE_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => setFilter({ from: p.from(), to: p.to() })}
              >
                {p.label}
              </button>
            ))}
          </div>
          <div className="filtergrid">
            <label className="field">
              <span>Payment method</span>
              <select
                value={methodId}
                onChange={(e) => setFilter({ methodId: e.target.value || undefined })}
              >
                <option value="">Any method</option>
                {accountMethods.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                    {m.is_active ? '' : ' (closed)'}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Category</span>
              <select
                value={categoryId === undefined ? '' : (categoryId ?? '__uncat')}
                onChange={(e) => {
                  const v = e.target.value;
                  setFilter({
                    categoryId: v === '' ? undefined : v === '__uncat' ? null : v,
                    includeSubcategories: undefined,
                  });
                }}
              >
                <option value="">Any category</option>
                <option value="__uncat">Uncategorized</option>
                {roots.map((r) => (
                  <optgroup key={r.id} label={r.name}>
                    <option value={r.id}>{r.name}</option>
                    {categoryChildren(categories, r.id).map((c) => (
                      <option key={c.id} value={c.id}>
                        {r.name} › {c.name}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Payee / payer</span>
              <select
                value={payeeId}
                onChange={(e) => setFilter({ payeeId: e.target.value || undefined })}
              >
                <option value="">Anyone</option>
                {payees.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Status</span>
              <select
                value={status}
                onChange={(e) =>
                  setFilter({ status: (e.target.value || undefined) as ActivityFilter['status'] })
                }
              >
                <option value="">Any status</option>
                <option value="cleared">Cleared</option>
                <option value="uncleared">Uncleared</option>
              </select>
            </label>
            <label className="field">
              <span>Tag</span>
              <select value={tag} onChange={(e) => setFilter({ tag: e.target.value || undefined })}>
                <option value="">Any tag</option>
                {tags.map((t) => (
                  <option key={t.id} value={t.name}>
                    #{t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>From</span>
              <input
                type="date"
                value={toDateInput(from)}
                onChange={(e) =>
                  setFilter({ from: e.target.value ? fromDateInput(e.target.value) : undefined })
                }
              />
            </label>
            <label className="field">
              <span>To</span>
              <input
                type="date"
                value={to ? toDateInput(to) : ''}
                onChange={(e) =>
                  setFilter({ to: e.target.value ? endOfDayIso(e.target.value) : undefined })
                }
              />
            </label>
          </div>
          <div className="iorow close">
            <button
              className="outline"
              onClick={clearAllFilters}
              disabled={!advancedFilterCount && !accountId}
            >
              Clear all filters
            </button>
          </div>
        </section>
      )}

      <section className="card activity-card">
        {visible.slice(listPage * 50, (listPage + 1) * 50).map((t) => (
          <TxRow
            key={t.id}
            t={t}
            categories={categories}
            balance={historyLoaded ? balanceById[t.id] : undefined}
            balanceLabel={narrowsWithinAccount ? 'Net' : 'Bal'}
            onClick={() => open({ kind: 'detail', id: t.id })}
            onOpenRef={(refId) => open({ kind: 'detail', id: refId })}
          />
        ))}
        {!visible.length && (
          <Empty text={historyLoaded ? 'No matching transactions.' : 'Loading…'} />
        )}
        {historyLoaded && pageCount > 1 && (
          <div className="list-pagination" role="navigation" aria-label="Activity pages">
            <button
              className="outline"
              disabled={listPage === 0}
              onClick={() => setListPage(listPage - 1)}
            >
              Previous
            </button>
            <span>
              Page {listPage + 1} of {pageCount}
            </span>
            <button
              className="outline"
              disabled={listPage + 1 >= pageCount}
              onClick={() => setListPage(listPage + 1)}
            >
              Next
            </button>
          </div>
        )}
      </section>
    </main>
  );
}
