import { useMemo, useState } from 'react';
import { money } from './lib';
import type { CategoryGroup } from './lib';
import { compactMoney, pieSlices, resolvePie, type PieNode } from './stats';
import { layoutPie, PIE_WIDTH } from './pieLayout';

const percent = (share: number) =>
  share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`;

/**
 * "By category" as a pie, each slice carrying its name, with the exact amounts listed below. Choosing a category that has
 * subcategories shows those as the pie; anything else opens its entries.
 */
export function CategoryPie({
  groups,
  onOpen,
}: {
  groups: CategoryGroup[];
  onOpen: (item: PieNode) => void;
}) {
  const [path, setPath] = useState<string[]>([]);
  const [hover, setHover] = useState<string | null>(null);
  // The path is kept as keys, so another month still shows the same category.
  const { nodes, trail } = useMemo(() => resolvePie(groups, path), [groups, path]);
  const { slices, total, refunded } = useMemo(() => pieSlices(nodes), [nodes]);
  const { height, cy, shapes } = useMemo(() => layoutPie(slices, percent), [slices]);

  const parent = trail[trail.length - 1];
  const go = (keys: string[]) => {
    setPath(keys);
    setHover(null);
  };
  const choose = (n: PieNode) =>
    n.children?.length ? go([...trail.map((t) => t.key), n.key]) : open(n);
  /** "No subcategory" only makes sense under its heading, so say which one elsewhere. */
  const open = (n: PieNode) =>
    onOpen(
      parent?.id && n.id === parent.id ? { ...n, name: `${parent.name} (no subcategory)` } : n
    );
  const shown = slices.find((s) => s.node.key === hover);

  return (
    <div className="pie">
      {total > 0 && (
        <svg
          viewBox={`0 0 ${PIE_WIDTH} ${height}`}
          aria-hidden="true"
          onPointerLeave={() => setHover(null)}
        >
          {slices.map(({ node, slot }, i) => {
            const { d, label } = shapes[i];
            const top = label.y - ((label.lines.length - 1) * 15) / 2;
            return (
              <g
                key={node.key}
                className={`slot${slot}${shown && shown.node !== node ? ' dim' : ''}`}
                onPointerEnter={() => setHover(node.key)}
                onClick={() => choose(node)}
              >
                <path d={d} />
                {label.outside && <path className="leader" d={label.outside.leader} />}
                <text
                  className={label.outside ? 'outside' : ''}
                  fontSize={label.size}
                  textAnchor={label.outside?.anchor ?? 'middle'}
                >
                  {label.lines.map((line, n) => (
                    <tspan key={n} x={label.x} y={top + n * 15} dy="0.35em">
                      {line}
                    </tspan>
                  ))}
                </text>
              </g>
            );
          })}
          <text className="piecentre" textAnchor="middle" x={PIE_WIDTH / 2}>
            <tspan x={PIE_WIDTH / 2} y={cy - 9}>
              {shown ? percent(shown.share) : 'Total'}
            </tspan>
            <tspan className="amount" x={PIE_WIDTH / 2} y={cy + 11}>
              {compactMoney(shown ? shown.node.total : total)}
            </tspan>
          </text>
        </svg>
      )}
      <div className="pielist">
        <div className="piecrumb">
          {parent ? (
            <>
              <button className="link" onClick={() => go(trail.slice(0, -1).map((t) => t.key))}>
                ‹ {trail.length > 1 ? trail[trail.length - 2].name : 'All categories'}
              </button>
              <b>{parent.name}</b>
              {!parent.rest && (
                <button className="link" onClick={() => onOpen(parent)}>
                  Entries
                </button>
              )}
            </>
          ) : (
            <span>Tap a category to see inside it</span>
          )}
        </div>
        {slices.map(({ node, share, slot }) => (
          <button
            key={node.key}
            className={`pierow${hover === node.key ? ' on' : ''}`}
            onClick={() => choose(node)}
            onPointerEnter={() => setHover(node.key)}
            onPointerLeave={() => setHover(null)}
            onFocus={() => setHover(node.key)}
            onBlur={() => setHover(null)}
          >
            <i className={`slot${slot}`} />
            <span>
              {node.name}
              {node.children?.length ? ' ›' : ''}
            </span>
            <em>{percent(share)}</em>
            <b>{money(node.total)}</b>
          </button>
        ))}
        {refunded.map((node) => (
          <button key={node.key} className="pierow" onClick={() => open(node)}>
            <i />
            <span>{node.name}</span>
            <em />
            <b>{money(node.total)}</b>
          </button>
        ))}
      </div>
    </div>
  );
}
