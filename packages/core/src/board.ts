/**
 * Board classification and the exchange benchmark each board's deviation is
 * measured against.
 *
 * The formulas live in deviation.ts; these are the code-level facts that feed
 * them, kept separate so they can be unit-tested on their own.
 */

export type BoardKind = 'main' | 'chinext' | 'star';

export function boardKindFor(code: string): BoardKind {
  const digits = code.split('.')[0] ?? '';
  if (/^68[89]/.test(digits)) {
    return 'star';
  }
  if (/^30/.test(digits)) {
    return 'chinext';
  }
  return 'main';
}

/**
 * The benchmark the exchange uses for this board. Two traps live here: ChiNext
 * uses 399102 (创业板综合指数), not 399006 (创业板指); the Shenzhen main board
 * uses 399107 (深证A指), not 399001 (深证成指). Both "popular" choices reproduce
 * wrong wall prices — see docs/severe-deviation-indicator.md.
 */
export function benchmarkIndexFor(code: string, exchange?: string): string {
  const board = boardKindFor(code);
  if (board === 'star') {
    return '000688.SH';
  }
  if (board === 'chinext') {
    return '399102.SZ';
  }
  const venue = (exchange ?? code.split('.')[1] ?? '').toUpperCase();
  return venue === 'SH' ? '000002.SH' : '399107.SZ';
}

/**
 * Whether a code is served by the exchange index endpoints. A curated header
 * list is not enough: the deviation benchmarks themselves (上证A指 000002.SH,
 * 深证A指 399107.SZ, 创业板综合指数 399102.SZ) are indices that nobody puts in a
 * watchlist. The ranges are unambiguous: on SSE the index family is 000xxx
 * (stocks live in 6xxxxx/9xxxxx), on SZSE it is 399xxx (stocks live in
 * 000xxx/002xxx/300xxx).
 */
export function isIndexLikeCode(code: string): boolean {
  const [digits, exchange] = code.trim().toUpperCase().split('.');
  if (digits === undefined || exchange === undefined) {
    return false;
  }
  if (/^899/.test(digits)) {
    return true;
  }
  if (exchange === 'SH' && /^000/.test(digits)) {
    return true;
  }
  if (exchange === 'SZ' && /^399/.test(digits)) {
    return true;
  }
  return false;
}

/** Main-board codes only: SSE 600/601/603/605 and SZSE 000/001/002/003. */
export function isMainBoardCode(code: string): boolean {
  return /^(60[0135]\d{3}|00[0123]\d{3})$/.test(code.slice(0, 6));
}

/** Beijing Stock Exchange: 430/83x/87x/88x/920. Its rules are separate and out of scope. */
export function isBseCode(code: string): boolean {
  return /^(43|83|87|88|92[0-9])/.test(code.slice(0, 6));
}

/**
 * A tradable A-share stock on one of the three covered boards. Ranges are used
 * instead of `boardKindFor` because that falls back to 'main' for ETFs, indices
 * and BSE names, none of which belong in a deviation shortlist.
 */
export function isStockCode(code: string): boolean {
  return /^(60[0135]\d{3}|00[0123]\d{3}|30[0-2]\d{3}|68[89]\d{3})$/.test(code.slice(0, 6));
}

/**
 * The daily price limit: 创业板 / 科创板 20%, 北交所 30%, 主板 ST 5%, else 10%.
 * 创业板 and 科创板 ST stocks keep 20%, so the board is checked before ST.
 */
export function limitPctOf(code: string, name?: string): number {
  const digits = code.slice(0, 6);
  if (/^(300|301|302)/.test(digits) || /^(688|689)/.test(digits)) {
    return 20;
  }
  if (/^(43|83|87|88|920)/.test(digits)) {
    return 30;
  }
  if (typeof name === 'string' && /ST/i.test(name)) {
    return 5;
  }
  return 10;
}

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/** The limit-up price for a reference close, snapped to the 0.01 tick. */
export function limitUpPrice(prevClose: number, code: string, name?: string): number {
  return round2(prevClose * (1 + limitPctOf(code, name) / 100));
}
