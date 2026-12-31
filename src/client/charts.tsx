import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useStore } from './store';
import { money } from './lib';
import { Empty } from './ui';
import { axisTicks, compactMoney, monthlyTotals, trendMonths, type MonthTotal } from './stats';
import type { TxView } from '../shared/types';

function ChartCard({
  title,
  sub,
  onRemove,
  children,
}: {
  title: string;
  sub: string;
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

/** "Jan ’26" for each January and the oldest month, otherwise just "Feb". */
const axisLabel = (m: MonthTotal, i: number) =>
  i === 0 || m.short === 'Jan' ? `${m.short} ’${m.label.slice(-2)}` : m.short;

/** Spending in every month so far. Opens on the latest months; older ones are a scroll away. */
export function MonthlyTrend({
  transactions,
  ready,
  accountId,
  accountLabel,
  onRemove,
  onOpenMonth,
}: {
  transactions: TxView[];
  ready: boolean;
  accountId?: string;
  accountLabel?: string;
  onRemove: () => void;
  onOpenMonth: (m: MonthTotal) => void;
}) {
  const { today } = useStore();
  /** Month under the pointer, and where it is across the visible part (%). */
  const [hover, setHover] = useState<{ i: number; at: number } | null>(null);
  const months = useMemo(
    () =>
      ready ? monthlyTotals(transactions, trendMonths(transactions, accountId), accountId) : [],
    [ready, transactions, accountId, today] // eslint-disable-line react-hooks/exhaustive-deps
  );
  const any = months.some((m) => m.expense > 0);

  // The scale follows the months in view, so one huge old month doesn't flatten the rest.
  const scroller = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ first: 0, last: Infinity });
  const measure = () => {
    const el = scroller.current;
    if (!el) return;
    const width = el.scrollWidth / months.length;
    const first = Math.round(el.scrollLeft / width);
    const last = Math.max(first, Math.round((el.scrollLeft + el.clientWidth) / width) - 1);
    setView((v) => (v.first === first && v.last === last ? v : { first, last }));
  };
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(el);
    return () => resized.disconnect();
  }, [months.length, accountId, any]); // eslint-disable-line react-hooks/exhaustive-deps

  const ticks = axisTicks(
    Math.max(0, ...months.slice(view.first, view.last + 1).map((m) => m.expense))
  );
  const top = ticks[ticks.length - 1];
  const height = (v: number) => `${top ? Math.min(1, Math.max(0, v) / top) * 100 : 0}%`;
  const hovered = hover ? months[hover.i] : undefined;
  const point = (i: number, column: HTMLElement) => {
    const plot = scroller.current!.getBoundingClientRect();
    const box = column.getBoundingClientRect();
    const at = ((box.left + box.width / 2 - plot.left) / plot.width) * 100;
    setHover({ i, at: Math.max(0, Math.min(100, at)) });
  };

  return (
    <ChartCard title="Monthly trend" sub={`Expense · ${accountLabel}`} onRemove={onRemove}>
      {!ready ? (
        <div className="chartwait">Loading…</div>
      ) : !any ? (
        <Empty text="No expense recorded yet." />
      ) : (
        <>
          <div className="chart">
            <Grid ticks={ticks} />
            <div
              className="chartscroll"
              ref={scroller}
              onScroll={() => {
                setHover(null);
                measure();
              }}
              onPointerLeave={() => setHover(null)}
            >
              <div className="chartcols">
                {months.map((m, i) => (
                  <button
                    key={m.from}
                    aria-label={`${m.label}: expense ${money(m.expense)}. Show entries.`}
                    onClick={() => onOpenMonth(m)}
                    onPointerEnter={(e) => point(i, e.currentTarget)}
                    onFocus={(e) => point(i, e.currentTarget)}
                    onBlur={() => setHover(null)}
                  >
                    <i className="expense" style={{ height: height(m.expense) }} />
                    <span>{axisLabel(m, i)}</span>
                  </button>
                ))}
              </div>
            </div>
            {hovered && (
              <Tip
                at={hover!.at}
                title={hovered.label}
                rows={[['expense', 'expense', money(hovered.expense)]]}
              />
            )}
          </div>
          <DataTable
            head={['Month', 'Expense']}
            rows={[...months].reverse().map((m) => [m.label, money(m.expense)])}
          />
        </>
      )}
    </ChartCard>
  );
}
