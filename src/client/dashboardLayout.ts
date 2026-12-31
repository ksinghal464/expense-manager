export type CustomWidget = { key: string; label: string; from: string; to: string | null };

/** Optional Home cards, in display order. */
export const CARDS = ['trend', 'pace', 'method', 'payee'] as const;
export type CardKey = (typeof CARDS)[number];

export type Layout = { totals: string[]; customWidgets: CustomWidget[]; cards: CardKey[] };

export const DEFAULT_LAYOUT: Layout = {
  totals: ['week', 'month'],
  customWidgets: [],
  cards: ['trend', 'pace', 'payee'],
};

export const LAYOUT_KEY = 'em_dashboard_layout_v2';

/** Read a stored layout, falling back to the default for anything missing or malformed. */
export function parseLayout(raw: string | null): Layout {
  try {
    const v = JSON.parse(raw || '') as Partial<Layout>;
    return {
      totals: Array.isArray(v.totals) ? v.totals : DEFAULT_LAYOUT.totals,
      customWidgets: Array.isArray(v.customWidgets) ? v.customWidgets : [],
      cards: Array.isArray(v.cards)
        ? CARDS.filter((c) => v.cards!.includes(c))
        : DEFAULT_LAYOUT.cards,
    };
  } catch {
    return DEFAULT_LAYOUT;
  }
}
