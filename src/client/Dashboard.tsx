import { useEffect, useMemo, useState } from 'react';
import { useStore } from './store';
import type { ActivityFilter } from './store';
import { api } from './api';
import { money, categoryDisplayName, groupCategoryTotals } from './lib';
import type { CategoryGroup } from './lib';
import { Empty, Err } from './ui';
import { accountBalances, entityTotals, rangeStats } from './stats';
import { MonthlyTrend, SpendingPace } from './charts';
import { CategoryPie } from './CategoryPie';
import { CARDS, LAYOUT_KEY, parseLayout, type CardKey, type CustomWidget } from './dashboardLayout';
import { TxRow } from './TxRow';
import { periodStart, PERIOD_PRESETS } from '../shared/period';
import { TRANSFER_BUCKET_ID } from '../shared/types';
import type { CategoryTotal, Dashboard as DashboardData, TxView } from '../shared/types';
import { IconPlus } from './icons';

type FrameData = {
  label: string;
  from: string;
  to: string | null;
  /** Missing until its figures are known. */
  stats?: { income: number; expense: number };
};

function todayInputValue(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ---- persist widget layout for the current browser tab session only ----
// (sessionStorage, not localStorage: "remain till the session is active",
// cleared automatically once the tab is closed.)
/** The widget layout is kept on this device; the chosen account only for this tab. */
const ACCOUNT_KEY = 'em_dashboard_account';
function readStored(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}
function writeStored(storage: () => Storage, key: string, value: string) {
  try {
    storage().setItem(key, value);
  } catch {
    // storage disabled: the choice lasts until reload
  }
}

/** Last rows of each breakdown view, shown while fresh ones load (e.g. on returning to Home). */
const lastRows = new Map<string, CategoryTotal[]>();

/** yyyy-mm-dd (local) -> UTC ISO instant at local midnight. */
function dateInputToIso(dateStr: string): string {
  return new Date(dateStr + 'T00:00:00').toISOString();
}
/** Exclusive upper bound: the ISO instant for the start of the day *after* dateStr. */
function dateInputToExclusiveEndIso(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() + 1);
  return d.toISOString();
}

type BreakdownType = 'expense' | 'income' | 'balance';

/**
 * "By category" / "By payment method" card: its own timeframe
 * tabs (with a custom date range option) + Expense/Income/Balance toggle,
 * scoped to whatever account is selected above, with each bar clickable
 * through to Activity pre-filtered accordingly.
 */
function BreakdownCard({
  title,
  emptyNoun,
  accountFilter,
  accountLabel,
  fetcher,
  buildFilter,
  onRemove,
  hideBalance,
  group,
  ready = true,
  limit,
  hiddenIds,
}: {
  title: string;
  emptyNoun: string;
  accountFilter: string;
  accountLabel?: string;
  fetcher: (
    from: string,
    to: string | null,
    accountId: string | undefined,
    type: 'expense' | 'income',
    signal?: AbortSignal
  ) => Promise<CategoryTotal[]>;
  buildFilter: (
    item: CategoryTotal,
    from: string,
    to: string | null,
    type: 'expense' | 'income',
    opts?: { includeSubcategories?: boolean }
  ) => ActivityFilter;
  onRemove?: () => void;
  /** Hide the Balance toggle (e.g. categories, where income − expense is meaningless). */
  hideBalance?: boolean;
  /** Group flat rows into expandable parent/child rows (category card). */
  group?: (rows: CategoryTotal[]) => CategoryGroup[];
  /** False while the data `fetcher` works from is still loading. */
  ready?: boolean;
  /** Show only the largest rows. */
  limit?: number;
  /** Row ids to leave out (closed cards in the payment-method card). */
  hiddenIds?: Set<string>;
}) {
  const { openActivity, revision } = useStore();
  const [key, setKey] = useState<string>('month');
  const [type, setType] = useState<BreakdownType>('expense');
  const [fetched, setFetched] = useState<{ view: string; rows: CategoryTotal[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggleExpanded = (k: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState(todayInputValue());
  const [showCustom, setShowCustom] = useState(false);

  const isCustom = key === 'custom';
  const from = useMemo(() => {
    if (isCustom) return customFrom ? dateInputToIso(customFrom) : periodStart('month');
    const preset = PERIOD_PRESETS.find((p) => p.key === key);
    return preset ? preset.from(Date.now()) : periodStart('month');
  }, [key, customFrom]); // eslint-disable-line react-hooks/exhaustive-deps
  const to = isCustom && customFrom ? dateInputToExclusiveEndIso(customTo) : null;

  // Only ever show rows that belong to the selected view, never another view's.
  const view = [title, accountFilter, type, from, to].join('|');
  const rows = fetched?.view === view ? fetched.rows : lastRows.get(view);
  const data = useMemo(
    () => (rows ?? []).filter((d) => !d.id || !hiddenIds?.has(d.id)).slice(0, limit),
    [rows, hiddenIds, limit]
  );
  const groups = useMemo(() => (group ? group(data) : null), [group, data]);

  useEffect(() => {
    if (!ready || (isCustom && !customFrom)) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    (async () => {
      try {
        const account = accountFilter || undefined;
        const fresh =
          type === 'balance'
            ? await mergeBalance(fetcher, from, to, account, controller.signal)
            : await fetcher(from, to, account, type, controller.signal);
        if (controller.signal.aborted) return;
        lastRows.set(view, fresh);
        setFetched({ view, rows: fresh });
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : 'Unable to load breakdown');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [view, ready, fetcher, revision, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const max = Math.max(
    ...(groups
      ? groups.flatMap((g) => [g, ...g.children]).map((d) => Math.abs(d.total))
      : data.map((d) => Math.abs(d.total))),
    1
  );
  const drillType: 'expense' | 'income' = type === 'income' ? 'income' : 'expense';
  const renderBar = (
    c: CategoryTotal,
    rowKey: string,
    opts: { includeSubcategories?: boolean; child?: boolean; toggleKey?: string } = {}
  ) => (
    <div
      className={'bar' + (opts.child ? ' barchild' : '')}
      key={rowKey}
      onClick={() =>
        openActivity(
          buildFilter(c, from, to, drillType, { includeSubcategories: opts.includeSubcategories })
        )
      }
    >
      <span className="barlabel">
        {opts.toggleKey !== undefined ? (
          <button
            type="button"
            className="bartoggle"
            aria-expanded={expanded.has(opts.toggleKey)}
            title={expanded.has(opts.toggleKey) ? 'Hide subcategories' : 'Show subcategories'}
            onClick={(e) => {
              e.stopPropagation();
              toggleExpanded(opts.toggleKey!);
            }}
          >
            {expanded.has(opts.toggleKey) ? '▾' : '▸'}
          </button>
        ) : groups && !opts.child ? (
          <span className="bartoggle placeholder" aria-hidden="true" />
        ) : null}
        <span className="barname">{c.name}</span>
      </span>
      <i
        className={c.total < 0 ? 'neg' : ''}
        style={{ width: `${Math.max(7, (Math.abs(c.total) / max) * 100)}%` }}
      ></i>
      <b className={type === 'balance' ? (c.total >= 0 ? 'positive' : 'negative') : ''}>
        {money(c.total)}
      </b>
    </div>
  );
  const label = isCustom
    ? customFrom
      ? `${customFrom} → ${customTo}`
      : 'Pick a custom range'
    : PERIOD_PRESETS.find((p) => p.key === key)?.label || 'This month';

  return (
    <section className="card">
      <div className="cardhead">
        <div>
          <h2>{title}</h2>
          <p>
            {accountFilter ? `${accountLabel} · ` : ''}
            {label}
          </p>
        </div>
        <div className="cardheadright">
          <div className="segmented small">
            <button
              className={type === 'expense' ? 'selected' : ''}
              onClick={() => setType('expense')}
            >
              Expense
            </button>
            <button
              className={type === 'income' ? 'selected' : ''}
              onClick={() => setType('income')}
            >
              Income
            </button>
            {!hideBalance && (
              <button
                className={type === 'balance' ? 'selected' : ''}
                onClick={() => setType('balance')}
              >
                Balance
              </button>
            )}
          </div>
          {onRemove && (
            <button className="framehead-remove" onClick={onRemove} title="Remove widget">
              ×
            </button>
          )}
        </div>
      </div>
      <div className="cattabs">
        {PERIOD_PRESETS.map((p) => (
          <button
            key={p.key}
            className={key === p.key ? 'selected' : ''}
            onClick={() => {
              setKey(p.key);
              setShowCustom(false);
            }}
          >
            {p.label}
          </button>
        ))}
        <button
          className={isCustom ? 'selected' : ''}
          onClick={() => {
            setKey('custom');
            setShowCustom(true);
          }}
        >
          Custom
        </button>
      </div>
      {showCustom && isCustom && (
        <div className="customrange">
          <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
          <span>to</span>
          <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
        </div>
      )}
      {!rows && (loading || !ready) ? (
        <div className="loading" role="status">
          Loading…
        </div>
      ) : error ? (
        <div>
          <Err msg={error} />
          <button className="outline" onClick={() => setAttempt((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : data.length ? (
        <div
          className={(groups ? 'piebars' : '') + (loading ? ' updating' : '')}
          aria-busy={loading}
        >
          {groups && (
            <CategoryPie
              groups={groups}
              onOpen={(c) =>
                openActivity(
                  buildFilter(c, from, to, drillType, {
                    includeSubcategories: c.includeSubcategories,
                  })
                )
              }
            />
          )}
          <div className="bars">
            {groups
              ? groups.flatMap((g) => {
                  const gKey = g.id ?? 'none';
                  const hasKids = g.children.length > 0;
                  const open = hasKids && expanded.has(gKey);
                  return [
                    renderBar(g, `g:${gKey}`, {
                      includeSubcategories: g.includeSubcategories,
                      toggleKey: hasKids ? gKey : undefined,
                    }),
                    ...(open
                      ? g.children.map((ch) =>
                          renderBar(ch, `c:${gKey}:${ch.id ?? 'none'}:${ch.name}`, { child: true })
                        )
                      : []),
                  ];
                })
              : data.map((c) => renderBar(c, c.id ?? 'none'))}
          </div>
        </div>
      ) : (
        <Empty
          text={`No ${type === 'balance' ? 'activity' : type} recorded for any ${emptyNoun} in this period.`}
        />
      )}
    </section>
  );
}

/** Fetch expense + income breakdowns and merge into a net (income - expense) per bucket. */
async function mergeBalance(
  fetcher: (
    from: string,
    to: string | null,
    accountId: string | undefined,
    type: 'expense' | 'income',
    signal?: AbortSignal
  ) => Promise<CategoryTotal[]>,
  from: string,
  to: string | null,
  accountId: string | undefined,
  signal?: AbortSignal
): Promise<CategoryTotal[]> {
  const [expenseRows, incomeRows] = await Promise.all([
    fetcher(from, to, accountId, 'expense', signal),
    fetcher(from, to, accountId, 'income', signal),
  ]);
  const map = new Map<string, CategoryTotal>();
  const keyOf = (r: CategoryTotal) => r.id ?? `name:${r.name}`;
  for (const r of expenseRows) {
    const k = keyOf(r);
    const cur = map.get(k) || { id: r.id, name: r.name, total: 0 };
    cur.total -= r.total;
    map.set(k, cur);
  }
  for (const r of incomeRows) {
    const k = keyOf(r);
    const cur = map.get(k) || { id: r.id, name: r.name, total: 0 };
    cur.total += r.total;
    map.set(k, cur);
  }
  return Array.from(map.values()).sort((a, b) => b.total - a.total);
}

/** A BreakdownCard fetcher that answers from the in-memory history. */
function localBreakdown(transactions: TxView[], by: 'method' | 'payee') {
  return async (
    from: string,
    to: string | null,
    accountId: string | undefined,
    type: 'expense' | 'income'
  ) => {
    const rows = entityTotals(transactions, by, from, to, accountId, type);
    // "Top payees" lists real payees only.
    return by === 'payee' ? rows.filter((r) => r.id && r.id !== TRANSFER_BUCKET_ID) : rows;
  };
}

export function Dashboard() {
  const { accounts, categories, methods, transactions, historyLoaded, go, open, openActivity } =
    useStore();
  const closedMethodIds = useMemo(
    () => new Set(methods.filter((m) => !m.is_active).map((m) => m.id)),
    [methods]
  );
  // Until the history is in memory, show the server's figures for the default view.
  const [dash, setDash] = useState<DashboardData | null>(null);
  useEffect(() => {
    if (historyLoaded) return;
    const controller = new AbortController();
    api
      .dashboard(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setDash(data);
      })
      .catch(() => {}); // the history brings the same figures a moment later
    return () => controller.abort();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const groupByCategory = useMemo(
    () => (rows: CategoryTotal[]) => groupCategoryTotals(rows, categories),
    [categories]
  );

  // ---- account scope: everything below reacts to this ----
  const [accountFilter, setAccountFilter] = useState(() => {
    const saved = readStored(() => sessionStorage, ACCOUNT_KEY);
    return accounts.some((a) => a.id === saved) ? saved! : '';
  });

  // ---- timeframe widgets ----
  const saved = useMemo(() => parseLayout(readStored(() => localStorage, LAYOUT_KEY)), []);
  const [activeKeys, setActiveKeys] = useState<string[]>(saved.totals);
  const [customWidgets, setCustomWidgets] = useState<CustomWidget[]>(saved.customWidgets);
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState(todayInputValue());
  const [showCustom, setShowCustom] = useState(false);

  // ---- optional cards (category is always shown) ----
  const [cards, setCards] = useState<CardKey[]>(saved.cards);
  const removeCard = (card: CardKey) => setCards((cur) => cur.filter((c) => c !== card));

  useEffect(() => {
    writeStored(
      () => localStorage,
      LAYOUT_KEY,
      JSON.stringify({ totals: activeKeys, customWidgets, cards })
    );
  }, [activeKeys, customWidgets, cards]);
  useEffect(() => {
    writeStored(() => sessionStorage, ACCOUNT_KEY, accountFilter);
  }, [accountFilter]);

  const frames = useMemo(
    () =>
      activeKeys.flatMap((key): (FrameData & { key: string })[] => {
        const preset = PERIOD_PRESETS.find((p) => p.key === key);
        const range = preset
          ? { label: preset.label, from: preset.from(Date.now()), to: null }
          : customWidgets.find((c) => c.key === key);
        if (!range) return [];
        const { label, from, to } = range;
        const stats = historyLoaded
          ? rangeStats(transactions, from, to, accountFilter || undefined)
          : !accountFilter
            ? dash?.frames.find((f) => f.key === key)
            : undefined;
        return [{ key, label, from, to, stats }];
      }),
    [activeKeys, customWidgets, historyLoaded, transactions, accountFilter, dash]
  );
  const balances = useMemo(
    () => (historyLoaded ? accountBalances(accounts, transactions) : dash?.balances),
    [historyLoaded, accounts, transactions, dash]
  );
  const methodTotals = useMemo(() => localBreakdown(transactions, 'method'), [transactions]);
  const payeeTotals = useMemo(() => localBreakdown(transactions, 'payee'), [transactions]);

  const addWidget = (key: string) => {
    if (!activeKeys.includes(key)) setActiveKeys((cur) => [...cur, key]);
  };
  const removeWidget = (key: string) => {
    setActiveKeys((cur) => cur.filter((k) => k !== key));
    setCustomWidgets((cur) => cur.filter((c) => c.key !== key));
  };
  const addCustomWidget = () => {
    if (!customFrom) return;
    const from = new Date(customFrom + 'T00:00:00').toISOString();
    const toExclusive = new Date(customTo + 'T00:00:00');
    toExclusive.setDate(toExclusive.getDate() + 1);
    const to = toExclusive.toISOString();
    const key = `custom-${customFrom}-${customTo}`;
    const label = `${customFrom} → ${customTo}`;
    setCustomWidgets((cur) =>
      cur.some((c) => c.key === key) ? cur : [...cur, { key, label, from, to }]
    );
    setActiveKeys((cur) => (cur.includes(key) ? cur : [...cur, key]));
    setShowCustom(false);
  };

  const availablePresets = PERIOD_PRESETS.filter((p) => !activeKeys.includes(p.key));

  const accountLabel = accountFilter
    ? accounts.find((a) => a.id === accountFilter)?.name
    : 'All accounts';

  const chartProps = {
    transactions,
    ready: historyLoaded,
    accountId: accountFilter || undefined,
    accountLabel,
  };
  const CARD_TITLES: Record<CardKey, string> = {
    trend: 'Monthly trend',
    pace: 'Spending pace',
    method: 'By payment method',
    payee: 'Top payees',
  };

  return (
    <main>
      <div className="accountscope">
        <span>Viewing</span>
        <select value={accountFilter} onChange={(e) => setAccountFilter(e.target.value)}>
          <option value="">All accounts</option>
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>

      <div className="framegrid">
        {frames.map((f) => {
          // Refunds are netted directly against expense (see rangeStats in
          // aggregate.ts), so no separate add-back is needed here.
          const amount = (v: number | undefined) => (v === undefined ? '…' : money(v));
          const net = f.stats && f.stats.income - f.stats.expense;
          return (
            <div className="framebox" key={f.key}>
              <div className="framehead">
                <b>{f.label}</b>
                <button onClick={() => removeWidget(f.key)} title="Remove widget">
                  ×
                </button>
              </div>
              <button
                className="framerow"
                onClick={() =>
                  openActivity({
                    type: 'income',
                    accountId: accountFilter || undefined,
                    from: f.from,
                    to: f.to,
                    label: `${f.label} · income${accountFilter ? ` · ${accountLabel}` : ''}`,
                  })
                }
              >
                <span>Income</span>
                <span className="amt-income">{amount(f.stats?.income)}</span>
              </button>
              <button
                className="framerow"
                onClick={() =>
                  openActivity({
                    type: 'expense',
                    accountId: accountFilter || undefined,
                    from: f.from,
                    to: f.to,
                    label: `${f.label} · expense${accountFilter ? ` · ${accountLabel}` : ''}`,
                  })
                }
              >
                <span>Expense</span>
                <span className="amt-expense">{amount(f.stats?.expense)}</span>
              </button>
              <button
                className="framerow balance"
                onClick={() =>
                  openActivity({
                    accountId: accountFilter || undefined,
                    from: f.from,
                    to: f.to,
                    label: f.label,
                  })
                }
              >
                <span>Balance</span>
                <span className={net !== undefined && net >= 0 ? 'positive' : ''}>
                  {amount(net)}
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {(availablePresets.length > 0 || showCustom) && (
        <div className="addwidget">
          <span>Add widget:</span>
          {availablePresets.map((p) => (
            <button key={p.key} onClick={() => addWidget(p.key)}>
              <IconPlus size={13} /> {p.label}
            </button>
          ))}
          <button onClick={() => setShowCustom((v) => !v)}>
            <IconPlus size={13} /> Custom range
          </button>
        </div>
      )}
      {showCustom && (
        <div className="customrange">
          <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
          <span>to</span>
          <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
          <button className="primary" onClick={addCustomWidget} disabled={!customFrom}>
            Add
          </button>
        </div>
      )}

      {balances?.length ? (
        <section className="card">
          <div className="cardhead">
            <h2>Account balances</h2>
          </div>
          <div className="balances">
            {balances.map((a) => {
              const bal = a.balance_minor ?? a.opening_balance_minor;
              return (
                <button
                  className="balance"
                  key={a.id}
                  onClick={() => openActivity({ accountId: a.id, label: a.name })}
                >
                  <span>{a.name}</span>
                  <b className={bal < 0 ? '' : 'positive'}>{money(bal)}</b>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      {(cards.includes('trend') || cards.includes('pace')) && (
        <div className="widgetpair">
          {cards.includes('trend') && (
            <MonthlyTrend
              {...chartProps}
              onRemove={() => removeCard('trend')}
              onOpenMonth={(m) =>
                openActivity({
                  type: 'expense',
                  accountId: accountFilter || undefined,
                  from: m.from,
                  to: m.to,
                  label: `${m.label} · expense${accountFilter ? ` · ${accountLabel}` : ''}`,
                })
              }
            />
          )}
          {cards.includes('pace') && (
            <SpendingPace {...chartProps} onRemove={() => removeCard('pace')} />
          )}
        </div>
      )}

      <BreakdownCard
        title="By category"
        emptyNoun="category"
        accountFilter={accountFilter}
        accountLabel={accountLabel}
        fetcher={api.dashboardCategories}
        hideBalance
        group={groupByCategory}
        buildFilter={(c, from, to, type, opts) => {
          const isSub = !!categories.find((x) => x.id === c.id)?.parent_id;
          // Subcategory rows show their bare name (they sit indented under
          // the parent), so give Activity the unambiguous "Parent › Child".
          const name = isSub ? categoryDisplayName(categories, c.id, c.name) : c.name;
          return {
            categoryId: c.id,
            includeSubcategories: opts?.includeSubcategories || undefined,
            type,
            accountId: accountFilter || undefined,
            from,
            to,
            label: `${name} · ${type}`,
          };
        }}
      />

      {cards.includes('method') && (
        <BreakdownCard
          title={CARD_TITLES.method}
          emptyNoun="payment method"
          ready={historyLoaded}
          hiddenIds={closedMethodIds}
          accountFilter={accountFilter}
          accountLabel={accountLabel}
          fetcher={methodTotals}
          buildFilter={(c, from, to, type) => ({
            methodId: c.id || undefined,
            type,
            accountId: accountFilter || undefined,
            from,
            to,
            label: `${c.name} · ${type}`,
          })}
          onRemove={() => removeCard('method')}
        />
      )}

      {cards.includes('payee') && (
        <BreakdownCard
          title={CARD_TITLES.payee}
          emptyNoun="payee"
          ready={historyLoaded}
          limit={8}
          hideBalance
          accountFilter={accountFilter}
          accountLabel={accountLabel}
          fetcher={payeeTotals}
          buildFilter={(c, from, to, type) => ({
            payeeId: c.id || undefined,
            type,
            accountId: accountFilter || undefined,
            from,
            to,
            label: `${c.name} · ${type}`,
          })}
          onRemove={() => removeCard('payee')}
        />
      )}

      {cards.length < CARDS.length && (
        <div className="addwidget">
          <span>Add card:</span>
          {CARDS.filter((c) => !cards.includes(c)).map((c) => (
            <button key={c} onClick={() => setCards((cur) => [...cur, c])}>
              <IconPlus size={13} /> {CARD_TITLES[c]}
            </button>
          ))}
        </div>
      )}

      <section className="card">
        <div className="cardhead">
          <h2>Recent activity</h2>
          <button className="link" onClick={() => go('activity')}>
            View all →
          </button>
        </div>
        {transactions.slice(0, 7).map((t) => (
          <TxRow
            key={t.id}
            t={t}
            categories={categories}
            onClick={() => open({ kind: 'detail', id: t.id })}
            onOpenRef={(refId) => open({ kind: 'detail', id: refId })}
          />
        ))}
        {!transactions.length && (
          <Empty text={historyLoaded ? 'No transactions yet.' : 'Loading…'} />
        )}
      </section>
    </main>
  );
}
