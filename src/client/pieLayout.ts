// Where the slices of the category pie and their names go. Plain geometry (no
// DOM), in SVG units that are roughly pixels.
import type { PieSlice } from './stats';

export const PIE_WIDTH = 340;
export const PIE_R = 146;
export const PIE_HOLE = 50;
const CX = PIE_WIDTH / 2;
const LINE = 15; // height of one line of text
const TAU = 2 * Math.PI;

export type PieLabel = {
  lines: string[];
  x: number;
  y: number;
  size: number;
  /** Outside the pie: side it is aligned to, and the line leading to its slice. */
  outside?: { anchor: 'start' | 'end'; leader: string };
};
export type PieShape = { d: string; label: PieLabel };

const textWidth = (s: string, size: number) => s.length * size * 0.58;
/** 0 = twelve o'clock, clockwise. */
const point = (cy: number, r: number, a: number) => ({
  x: CX + r * Math.sin(a),
  y: cy - r * Math.cos(a),
});

/** Whether a w × h box centred at angle `mid`, radius `r` stays inside the slice. */
function fits(w: number, h: number, r: number, mid: number, span: number): boolean {
  const cx = r * Math.sin(mid);
  const cy = -r * Math.cos(mid);
  for (const fx of [-1, -0.5, 0, 0.5, 1])
    for (const fy of [-1, 0, 1]) {
      const x = cx + (fx * w) / 2;
      const y = cy + (fy * h) / 2;
      const dist = Math.hypot(x, y);
      if (dist > PIE_R - 3 || dist < PIE_HOLE + 2) return false;
      let off = Math.atan2(x, -y) - mid;
      off -= TAU * Math.round(off / TAU);
      if (Math.abs(off) > span / 2) return false;
    }
  return true;
}

/** The name on one line, or broken at the space nearest its middle. */
function wrappings(name: string): string[][] {
  const spaces = [...name.matchAll(/ /g)].map((m) => m.index);
  if (!spaces.length) return [[name]];
  const at = spaces.reduce((a, b) =>
    Math.abs(b - name.length / 2) < Math.abs(a - name.length / 2) ? b : a
  );
  return [[name], [name.slice(0, at), name.slice(at + 1)]];
}

const clip = (name: string, max: number) =>
  name.length <= max ? name : `${name.slice(0, max - 1).trimEnd()}…`;

/** The name and percentage on the slice itself, or null when there is no room for it. */
function inside(slice: PieSlice, percent: string, mid: number, span: number) {
  const attempt = (lines: string[]) => {
    for (const size of [12, 11])
      for (const r of [100, 108, 92, 114, 84]) {
        const w = Math.max(...lines.map((l) => textWidth(l, size)));
        if (fits(w, lines.length * LINE, r, mid, span)) return { lines, size, r };
      }
    return null;
  };
  const { name } = slice.node;
  for (const lines of wrappings(name)) {
    const hit = attempt([...lines, percent]);
    if (hit) return hit;
  }
  // A big slice keeps its label on it, shortened; the list has the full name.
  if (slice.share >= 0.12)
    for (let max = name.length - 1; max >= 5; max--) {
      const hit = attempt([clip(name, max), percent]);
      if (hit) return hit;
    }
  return null;
}

/** Outlines and labels for every slice, and the drawing height they need. */
export function layoutPie(
  slices: PieSlice[],
  percent: (share: number) => string
): { height: number; cy: number; shapes: PieShape[] } {
  let start = 0;
  const parts = slices.map((slice) => {
    const from = start * TAU;
    start += slice.share;
    const span = slice.share * TAU;
    const mid = from + span / 2;
    return { slice, from, span, mid, room: inside(slice, percent(slice.share), mid, span) };
  });

  // Names that don't fit go to the empty corners beside the circle, each corner
  // stacked outwards from twelve or six o'clock so that no two lines cross.
  const corner = (mid: number) => ({ right: mid < Math.PI, top: Math.cos(mid) >= 0 });
  const stacks = new Map<string, typeof parts>();
  for (const p of parts.filter((q) => !q.room)) {
    const c = corner(p.mid);
    const key = `${c.right}|${c.top}`;
    stacks.set(key, [...(stacks.get(key) ?? []), p]);
  }
  for (const list of stacks.values())
    list.sort((a, b) => Math.abs(Math.sin(a.mid)) - Math.abs(Math.sin(b.mid)));
  const pad = (top: boolean) => {
    const most = Math.max(
      0,
      ...[true, false].map((right) => stacks.get(`${right}|${top}`)?.length ?? 0)
    );
    return most ? 12 + (most - 1) * 12 : 2;
  };
  const cy = pad(true) + PIE_R;
  const height = cy + PIE_R + pad(false);

  return {
    height,
    cy,
    shapes: parts.map((p) => {
      const d = outline(cy, p.from, p.span);
      if (p.room) {
        const { x, y } = point(cy, p.room.r, p.mid);
        return { d, label: { lines: p.room.lines, size: p.room.size, x, y } };
      }
      const { right, top } = corner(p.mid);
      const row = stacks.get(`${right}|${top}`)!.indexOf(p);
      const y = top ? 8 + row * LINE : height - 8 - row * LINE;
      const text = `${clip(p.slice.node.name, 15)} ${percent(p.slice.share)}`;
      const x = right ? PIE_WIDTH : 0;
      // Room to spare, as a phone's own font can be wider than ours.
      const gap = textWidth(text, 11) * 1.12 + 8;
      const end = right ? x - gap : gap;
      const edge = point(cy, PIE_R - 4, p.mid);
      return {
        d,
        label: {
          lines: [text],
          size: 11,
          x,
          y,
          outside: {
            anchor: right ? 'end' : 'start',
            leader: `M${end} ${y}L${edge.x} ${edge.y}`,
          },
        },
      };
    }),
  };
}

function outline(cy: number, from: number, span: number): string {
  // An arc can't end where it starts, so a full circle stops a hair short.
  const to = from + Math.min(span, TAU - 0.0001);
  const big = to - from > Math.PI ? 1 : 0;
  const [a, b] = [point(cy, PIE_R, from), point(cy, PIE_R, to)];
  const [c, e] = [point(cy, PIE_HOLE, to), point(cy, PIE_HOLE, from)];
  return `M${a.x} ${a.y}A${PIE_R} ${PIE_R} 0 ${big} 1 ${b.x} ${b.y}L${c.x} ${c.y}A${PIE_HOLE} ${PIE_HOLE} 0 ${big} 0 ${e.x} ${e.y}Z`;
}
