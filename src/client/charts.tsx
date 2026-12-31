import { useMemo, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { money } from './lib';
import { Empty } from './ui';
import { axisTicks, compactMoney, monthlyTotals, spendingPace, type MonthTotal } from './stats';
import type { TxView } from '../shared/types';

function ChartCard({
  title,
  sub,
  tools,
  onRemove,
  children,
}: {
  title: string;
  sub: string;
  tools?: ReactNode;
  onRemove: () => void;
  children: ReactNode;
}) {
  return (
    <section className="card">
      <div className="cardhead">
        <div>
          <h2>{title}</h2>
          <p>{sub}</p>
        </div>
        <div className="cardheadright">
          {tools}
          <button className="framehead-remove" onClick={onRemove} title="Remove widget">
            ×
          </button>
        </div>
      </div>
      {children}
    </section>
  );
}

/** Horizontal gridlines with their amounts, behind the plot. */
function Grid({ ticks }: { ticks: number[] }) {
  const top = ticks[ticks.length - 1] || 1;
  return (
    <div className="chartgrid" aria-hidden="true">
      {ticks.map((t) => (
        <span key={t} style={{ bottom: `${(t / top) * 100}%` }}>
          <em>{compactMoney(t)}</em>
        </span>
      ))}
    </div>
  );
}

function DataTable({ head, rows }: { head: string[]; rows: string[][] }) {
  return (
    <details className="charttable">
      <summary>Show numbers</summary>
      <div>
        <table>
          <thead>
            <tr>
              {head.map((h) => (
                <th key={h}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r[0]}>
                {r.map((c, i) => (
                  <td key={i}>{c}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Tip({ at, title, rows }: { at: number; title: string; rows: [string, string, string][] }) {
  return (
    // Anchored by the matching point of its own width, so it never leaves the plot.
    <div className="charttip" style={{ left: `${at}%`, transform: `translateX(-${at}%)` }}>
      <span>{title}</span>
      {rows.map(([kind, label, value]) => (
        <div key={label}>
          <i className={`key ${kind}`} />
          <b>{value}</b> {label}
        </div>
      ))}
    </div>
  );
}

type ChartProps = {
  transactions: TxView[];
  ready: boolean;
  accountId?: string;
  accountLabel?: string;
  onRemove: () => void;
};

export function MonthlyTrend({
  transactions,
  ready,
  accountId,
  accountLabel,
  onRemove,
  onOpenMonth,
}: ChartProps & { onOpenMonth: (m: MonthTotal) => void }) {
  const [count, setCount] = useState(6);
  const [hover, setHover] = useState<number | null>(null);
  const months = useMemo(
    () => (ready ? monthlyTotals(transactions, count, accountId) : []),
    [ready, transactions, count, accountId]
  );
  const ticks = axisTicks(Math.max(0, ...months.flatMap((m) => [m.income, m.expense])));
  const top = ticks[ticks.length - 1];
  const height = (v: number) => `${top ? (Math.max(0, v) / top) * 100 : 0}%`;
  const hovered = hover !== null ? months[hover] : undefined;

  return (
    <ChartCard
      title="Monthly trend"
      sub={`${accountLabel} · tap a month to see its entries`}
      onRemove={onRemove}
      tools={
        <div className="segmented small">
          {[6, 12].map((n) => (
            <button key={n} className={count === n ? 'selected' : ''} onClick={() => setCount(n)}>
              {n} months
            </button>
          ))}
        </div>
      }
    >
      {!ready ? (
        <div className="chartwait">Loading…</div>
      ) : !top ? (
        <Empty text={`Nothing recorded in the last ${count} months.`} />
      ) : (
        <>
          <div className="chartlegend">
            <span>
              <i className="key income" /> Income
            </span>
            <span>
              <i className="key expense" /> Expense
            </span>
          </div>
          <div className="chart">
            <Grid ticks={ticks} />
            <div className="chartcols" onPointerLeave={() => setHover(null)}>
              {months.map((m, i) => (
                <button
                  key={m.from}
                  aria-label={`${m.label}: income ${money(m.income)}, expense ${money(m.expense)}. Show entries.`}
                  onClick={() => onOpenMonth(m)}
                  onPointerEnter={() => setHover(i)}
                  onFocus={() => setHover(i)}
                  onBlur={() => setHover(null)}
                >
                  <i className="income" style={{ height: height(m.income) }} />
                  <i className="expense" style={{ height: height(m.expense) }} />
                  <span>{m.short}</span>
                </button>
              ))}
            </div>
            {hovered && (
              <Tip
                at={((hover! + 0.5) / months.length) * 100}
                title={hovered.label}
                rows={[
                  ['income', 'income', money(hovered.income)],
                  ['expense', 'expense', money(hovered.expense)],
                  ['none', 'net', money(hovered.income - hovered.expense)],
                ]}
              />
            )}
          </div>
          <DataTable
            head={['Month', 'Income', 'Expense', 'Net']}
            rows={[...months]
              .reverse()
              .map((m) => [
                m.label,
                money(m.income),
                money(m.expense),
                money(m.income - m.expense),
              ])}
          />
        </>
      )}
    </ChartCard>
  );
}

export function SpendingPace({
  transactions,
  ready,
  accountId,
  accountLabel,
  onRemove,
}: ChartProps) {
  const [day, setDay] = useState<number | null>(null); // 0-based, under the pointer
  const pace = useMemo(
    () => (ready ? spendingPace(transactions, accountId) : null),
    [ready, transactions, accountId]
  );
  const head = { title: 'Spending pace', onRemove };
  if (!pace)
    return (
      <ChartCard {...head} sub={`${accountLabel} · this month against last month`}>
        <div className="chartwait">Loading…</div>
      </ChartCard>
    );

  const { current, previous, currentLabel, previousLabel, previousSoFar } = pace;
  const days = Math.max(31, previous.length);
  const ticks = axisTicks(Math.max(0, ...current, ...previous));
  const top = ticks[ticks.length - 1];
  const x = (i: number) => (i / (days - 1)) * 100;
  const y = (v: number) => (top ? (Math.max(0, v) / top) * 100 : 0); // % up from the baseline
  const path = (vals: number[]) => vals.map((v, i) => `${x(i)},${100 - y(v)}`).join(' ');
  const spent = current[current.length - 1];
  const diff = spent - previousSoFar;

  const onPointer = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - box.left) / box.width) * (days - 1));
    setDay(Math.max(0, Math.min(days - 1, i)));
  };
  const onKey = (e: KeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    setDay((d) => Math.max(0, Math.min(days - 1, (d ?? current.length - 1) + step)));
  };
  const at = (vals: number[], i: number) => (i < vals.length ? money(vals[i]) : '—');

  return (
    <ChartCard {...head} sub={`${accountLabel} · this month against last month`}>
      {!top ? (
        <Empty text="No spending recorded this month or last month." />
      ) : (
        <>
          <div className="chartheadline">
            <strong>{money(spent)}</strong>
            <span>
              spent by {current.length} {currentLabel} ·{' '}
              {diff === 0
                ? `same as ${previousLabel} by this day`
                : `${money(Math.abs(diff))} ${diff > 0 ? 'more' : 'less'} than ${previousLabel} by this day`}
            </span>
          </div>
          <div className="chartlegend">
            <span>
              <i className="key expense" /> {currentLabel}
            </span>
            <span>
              <i className="key previous" /> {previousLabel}
            </span>
          </div>
          <div className="chart">
            <Grid ticks={ticks} />
            <div
              className="chartline"
              tabIndex={0}
              role="group"
              aria-label="Running spending by day. Use the left and right arrow keys to read each day."
              onPointerMove={onPointer}
              onPointerDown={onPointer}
              onPointerLeave={() => setDay(null)}
              onBlur={() => setDay(null)}
              onKeyDown={onKey}
            >
              <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
                <polyline className="previous" points={path(previous)} />
                <polyline className="expense" points={path(current)} />
              </svg>
              <i
                className="dot"
                style={{ left: `${x(current.length - 1)}%`, bottom: `${y(spent)}%` }}
              />
              {day !== null && <i className="crosshair" style={{ left: `${x(day)}%` }} />}
              {[1, 8, 15, 22, 29].map((d) => (
                <span key={d} style={{ left: `${x(d - 1)}%` }} aria-hidden="true">
                  {d}
                </span>
              ))}
              {day !== null && (
                <div aria-live="polite">
                  <Tip
                    at={x(day)}
                    title={`Day ${day + 1}`}
                    rows={[
                      ['expense', currentLabel, at(current, day)],
                      ['previous', previousLabel, at(previous, day)],
                    ]}
                  />
                </div>
              )}
            </div>
          </div>
          <DataTable
            head={['Day', currentLabel, previousLabel]}
            rows={Array.from({ length: Math.max(current.length, previous.length) }, (_, i) => [
              String(i + 1),
              at(current, i),
              at(previous, i),
            ])}
          />
        </>
      )}
    </ChartCard>
  );
}
