import { describe, expect, it } from 'vitest';
import { layoutPie, PIE_WIDTH } from '../client/pieLayout';
import { pieSlices } from '../client/stats';

const layout = (items: [string, number][]) =>
  layoutPie(
    pieSlices(items.map(([name, total]) => ({ key: name, id: name, name, total }))).slices,
    (s) => `${Math.round(s * 100)}%`
  );

describe('layoutPie', () => {
  it('writes names on the slices with room and moves the others outside', () => {
    const { shapes, height } = layout([
      ['Personal', 18577],
      ['Food', 10035],
      ['Household', 8514],
      ['Health Care', 3014],
      ['Investment', 1500],
      ['Entertainment', 498],
    ]);
    const out = shapes.map((s) => !!s.label.outside);
    expect(out.slice(0, 3)).toEqual([false, false, false]);
    expect(out.slice(4)).toEqual([true, true]);
    expect(shapes[0].label.lines).toEqual(['Personal', '44%']);
    expect(shapes[5].label.lines).toEqual(['Entertainment 1%']);
    // Outside names are on separate lines and within the drawing.
    const ys = shapes.filter((s) => s.label.outside).map((s) => s.label.y);
    expect(new Set(ys).size).toBe(ys.length);
    for (const y of ys) expect(y > 0 && y < height).toBe(true);
  });

  it('copes with one slice, long names and many equal slices', () => {
    expect(layout([['Rent', 5]]).shapes[0].d).not.toContain('NaN');
    const long = 'Subscriptions and memberships of every kind';
    for (const n of [2, 3, 5, 7]) {
      const { shapes, height } = layout(
        Array.from({ length: n }, (_, i): [string, number] => [`${long} ${i}`, 100 - i])
      );
      expect(shapes).toHaveLength(n);
      for (const { label } of shapes) {
        expect(label.x >= 0 && label.x <= PIE_WIDTH && label.y > 0 && label.y < height).toBe(true);
        expect(label.lines.join('').length).toBeGreaterThan(3);
      }
    }
    expect(layout([]).shapes).toEqual([]);
  });
});
