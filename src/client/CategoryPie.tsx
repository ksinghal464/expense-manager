import { useMemo, useState } from 'react';
import { money } from './lib';
import type { CategoryGroup } from './lib';
import { compactMoney, pieSlices, resolvePie, type PieNode } from './stats';

const percent = (share: number) =>
  share > 0 && share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`;

/** Visible gap between slices, in hundredths of the circle. */
const GAP = 0.6;

/**
 * "By category" as a ring with its own list. Choosing a category that has
 * subcategories shows those as the ring; anything else opens its entries.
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
  const { slices, total } = useMemo(() => pieSlices(nodes), [nodes]);
  if (!total) return null;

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

  let start = 0;
  return (
    <div className="pie">
      <div className="piering" onPointerLeave={() => setHover(null)}>
        <svg viewBox="0 0 100 100" aria-hidden="true">
          {slices.map(({ node, share, slot }) => {
            const at = start;
            start += share * 100;
            const gap = slices.length > 1 ? GAP : 0;
            const length = Math.max(share * 100 - gap, 0.3);
            return (
              <circle
                key={node.key}
                className={`slot${slot}${shown && shown.node !== node ? ' dim' : ''}`}
                cx="50"
                cy="50"
                r="40"
                pathLength="100"
                strokeDasharray={`${length} ${100 - length}`}
                strokeDashoffset={-(at + gap / 2)}
                onPointerEnter={() => setHover(node.key)}
                onClick={() => choose(node)}
              />
            );
          })}
        </svg>
        <div className="piecentre">
          <span>{shown ? shown.node.name : parent ? parent.name : 'Total'}</span>
          <b>{compactMoney(shown ? shown.node.total : total)}</b>
          {shown && <span>{percent(shown.share)}</span>}
        </div>
      </div>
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
      </div>
    </div>
  );
}
