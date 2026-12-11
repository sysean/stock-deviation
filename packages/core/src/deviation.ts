/**
 * The exchange "severe abnormal price movement" (严重异常波动) indicator.
 *
 * Formula, verbatim from 上海证券交易所交易规则 5.4.2:
 *   收盘价格涨跌幅偏离值累计值 =（期末收盘价 / 期初前收盘价 − 1）× 100%
 *                               −（对应指数期末收盘点位 / 期初前收盘点位 − 1）× 100%
 * with closes adjusted for splits and dividends. It is a compound interval
 * difference, NOT a sum of daily deviations — see the tests.
 *
 * Everything here is pure: callers filter suspended and limit-free sessions and
 * feed an already adjusted, ascending series. No I/O, no clock.
 */

import { boardKindFor, type BoardKind } from './board.ts';

export interface DailyClose {
  /** "YYYY-MM-DD" */
  date: string;
  /** The close the formula runs on: adjusted for splits and dividends. */
  close: number;
  /**
   * The unadjusted close, when the source has both. A price shown to a person —
   * a trigger price, say — has to be in raw units, so the maths keeps this
   * alongside and converts on the way out.
   */
  raw?: number;
}

export interface BoardRule {
  /** 3-session cumulative deviation of an ordinary abnormal move, in percent. */
  ordinary3dPct: number;
  /** 10-session cumulative deviation thresholds, in percent. */
  severe10dUpPct: number;
  severe10dDownPct: number;
  /** 30-session cumulative deviation thresholds, in percent. */
  severe30dUpPct: number;
  severe30dDownPct: number;
  /** Same-direction ordinary moves inside 10 sessions that count as severe. */
  severeHitsIn10d: number;
}

export const BOARD_RULES: Record<BoardKind, BoardRule> = {
  main: {
    ordinary3dPct: 20,
    severe10dUpPct: 100,
    severe10dDownPct: -50,
    severe30dUpPct: 200,
    severe30dDownPct: -70,
    severeHitsIn10d: 4,
  },
  chinext: {
    ordinary3dPct: 30,
    severe10dUpPct: 100,
    severe10dDownPct: -50,
    severe30dUpPct: 200,
    severe30dDownPct: -70,
    severeHitsIn10d: 3,
  },
  star: {
    ordinary3dPct: 30,
    severe10dUpPct: 100,
    severe10dDownPct: -50,
    severe30dUpPct: 200,
    severe30dDownPct: -70,
    severeHitsIn10d: 3,
  },
};

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

const pctChange = (from: number, to: number): number => (to / from - 1) * 100;

/** The exchange formula: the stock's interval move minus the benchmark's. */
export function deviationPct(
  anchorClose: number,
  endClose: number,
  indexAnchor: number,
  indexEnd: number,
): number {
  return round2(pctChange(anchorClose, endClose) - pctChange(indexAnchor, indexEnd));
}

export interface DeviationWindow {
  sessions: number;
  /** Session whose previous close anchors the window (期初前收盘). */
  anchorDate: string;
  endDate: string;
  /** Anchor close the formula uses (adjusted). */
  anchorClose: number;
  /** Anchor close in raw prices, when the series carries it. */
  anchorRaw: number;
  endClose: number;
  endRaw: number;
  stockPct: number;
  indexPct: number;
  deviationPct: number;
}

/**
 * Deviation over the last `sessions` sessions of an ascending series. Needs
 * `sessions + 1` stock closes, because the anchor is the close *before* the
 * window. Returns null when the series is too short or the benchmark has no
 * close on a boundary date.
 */
export function deviationWindow(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  sessions: number,
): DeviationWindow | null {
  if (sessions < 1 || stock.length < sessions + 1) {
    return null;
  }
  const anchor = stock[stock.length - sessions - 1];
  const end = stock[stock.length - 1];
  if (anchor === undefined || end === undefined) {
    return null;
  }
  const indexByDate = new Map(index.map((bar) => [bar.date, bar.close]));
  const indexAnchor = indexByDate.get(anchor.date);
  const indexEnd = indexByDate.get(end.date);
  if (indexAnchor === undefined || indexEnd === undefined) {
    return null;
  }
  return {
    sessions,
    anchorDate: anchor.date,
    endDate: end.date,
    anchorClose: anchor.close,
    anchorRaw: anchor.raw ?? anchor.close,
    endClose: end.close,
    endRaw: end.raw ?? end.close,
    stockPct: round2(pctChange(anchor.close, end.close)),
    indexPct: round2(pctChange(indexAnchor, indexEnd)),
    deviationPct: deviationPct(anchor.close, end.close, indexAnchor, indexEnd),
  };
}

/**
 * The price at which a window reaches `targetPct`, given how far the benchmark
 * has already moved. Snapped away from the threshold on the 0.01 A-share tick so
 * the answer is the first price that actually reaches it.
 */
export function priceForDeviation(
  anchorClose: number,
  targetPct: number,
  indexPct: number,
  tick = 0.01,
): number {
  const raw = anchorClose * (1 + (targetPct + indexPct) / 100);
  const steps = raw / tick;
  const snapped = targetPct >= 0
    ? Math.ceil(steps - 1e-9)
    : Math.floor(steps + 1e-9);
  return round2(snapped * tick);
}

export interface WindowProjection {
  /** Sessions the window spans: 10 or 30. */
  sessions: number;
  /** Anchor date of the next session's window — one session later than today's. */
  anchorDate: string;
  /** Anchor close, in raw prices. */
  anchorClose: number;
  /**
   * Benchmark move from the anchor to the latest close, in percent. The
   * projection holds it there: "the index does not move tomorrow" means it stays
   * at today's level, not that it returns to its anchor level.
   */
  indexPct: number;
  triggers: { up: number; down: number };
  /** Move from the latest close to each trigger, in percent. */
  roomUpPct: number;
  roomDownPct: number;
}

export interface NextSessionProjection {
  /** Date of the latest close the projection is based on. */
  baseDate: string;
  /** Latest close, in raw prices. */
  baseClose: number;
  ten: WindowProjection;
  thirty: WindowProjection | null;
}

export type SevereThreshold = 'none' | 'up10' | 'down10' | 'up30' | 'down30';

export interface SevereAssessment {
  rule: BoardRule;
  window10: DeviationWindow | null;
  window30: DeviationWindow | null;
  /** The strongest hit; the 10-session thresholds take precedence over the 30-session ones. */
  threshold: SevereThreshold;
  /** What the next session would need to reach a threshold. Null on a short series. */
  next: NextSessionProjection | null;
}

/**
 * Projects the next session: which close, tomorrow, would push the 10- or
 * 30-session deviation to its threshold, assuming the benchmark holds the level
 * it has already reached.
 *
 * The anchor moves one session forward, so this is NOT today's window anchor:
 * tomorrow's 10-session window covers the last nine closes plus tomorrow, and is
 * anchored on the close ten sessions back. Passing today's anchor here is the
 * classic off-by-one that makes the projected wall price too low.
 */
export function projectNextSession(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  board: BoardKind,
): NextSessionProjection | null {
  const rule = BOARD_RULES[board];
  const last = stock[stock.length - 1];
  if (last === undefined) {
    return null;
  }
  const indexByDate = new Map(index.map((bar) => [bar.date, bar.close]));
  const indexLast = indexByDate.get(last.date);
  if (indexLast === undefined) {
    return null;
  }
  const baseClose = last.raw ?? last.close;

  const project = (sessions: number, upPct: number, downPct: number): WindowProjection | null => {
    const anchor = stock[stock.length - sessions];
    if (anchor === undefined) {
      return null;
    }
    const indexAnchor = indexByDate.get(anchor.date);
    if (indexAnchor === undefined) {
      return null;
    }
    // Snap in raw price space: the 0.01 tick is a fact about traded prices, and
    // an adjusted price's 0.01 is a fraction of a real tick. Snapping after
    // rescaling is off by a cent on either side of the threshold.
    const anchorRaw = anchor.raw ?? anchor.close;
    // Full precision feeds the tick snap; rounding here moves the wall by a cent
    // whenever the true price sits just under a 0.01 boundary.
    const indexPctRaw = pctChange(indexAnchor, indexLast);
    const triggers = {
      up: priceForDeviation(anchorRaw, upPct, indexPctRaw),
      down: priceForDeviation(anchorRaw, downPct, indexPctRaw),
    };
    return {
      sessions,
      anchorDate: anchor.date,
      anchorClose: round2(anchorRaw),
      indexPct: round2(indexPctRaw),
      triggers,
      roomUpPct: round2((triggers.up / baseClose - 1) * 100),
      roomDownPct: round2((triggers.down / baseClose - 1) * 100),
    };
  };

  const ten = project(10, rule.severe10dUpPct, rule.severe10dDownPct);
  if (ten === null) {
    return null;
  }
  return {
    baseDate: last.date,
    baseClose,
    ten,
    thirty: project(30, rule.severe30dUpPct, rule.severe30dDownPct),
  };
}

export interface FlatHoldStep {
  /** Sessions ahead of the latest close: 1 is the next session. */
  sessionsAhead: number;
  /** Anchor date of the window that ends on that session. */
  anchorDate: string;
  /** Anchor close, in raw prices. */
  anchorClose: number;
  /** Deviation on that session if the stock holds the latest close meanwhile. */
  deviationPct: number;
  /** Price that reaches the up threshold on that session. */
  triggerUp: number;
  /** Move from the latest close to that price, in percent. */
  roomUpPct: number;
}

/**
 * How long a big session keeps counting. The 10-session window slides one
 * session per day, so a close stays inside every window anchored before it: a
 * jump on day D is still counted by the window ending on D+9, and only stops
 * counting when D itself becomes the anchor on D+10. Holding closes flat, this
 * returns the deviation and the tolerated close for each of the next `steps`
 * sessions — the day-by-day answer to "how many sessions do I have to hold this
 * thing down".
 */
export function flatHoldLadder(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  board: BoardKind,
  steps = 10,
): FlatHoldStep[] {
  const rule = BOARD_RULES[board];
  const last = stock[stock.length - 1];
  if (last === undefined || stock.length < 10 || steps < 1) {
    return [];
  }
  const indexByDate = new Map(index.map((bar) => [bar.date, bar.close]));
  const indexLast = indexByDate.get(last.date);
  if (indexLast === undefined) {
    return [];
  }
  const baseClose = last.raw ?? last.close;

  const ladder: FlatHoldStep[] = [];
  for (let ahead = 1; ahead <= steps; ahead += 1) {
    const stockAhead = [...stock];
    const indexAhead = [...index];
    for (let day = 1; day <= ahead; day += 1) {
      stockAhead.push({ date: `+${day}`, close: last.close, raw: baseClose });
      indexAhead.push({ date: `+${day}`, close: indexLast });
    }
    // The window ending on the projected session is anchored 11 closes back.
    const anchor = stockAhead[stockAhead.length - 11];
    if (anchor === undefined || anchor.date.startsWith('+')) {
      break;
    }
    const indexAnchor = new Map(indexAhead.map((bar) => [bar.date, bar.close])).get(anchor.date);
    if (indexAnchor === undefined) {
      break;
    }
    const anchorRaw = anchor.raw ?? anchor.close;
    const indexPctRaw = pctChange(indexAnchor, indexLast);
    const triggerUp = priceForDeviation(anchorRaw, rule.severe10dUpPct, indexPctRaw);
    ladder.push({
      sessionsAhead: ahead,
      anchorDate: anchor.date,
      anchorClose: round2(anchorRaw),
      deviationPct: deviationWindow(stockAhead, indexAhead, 10)?.deviationPct ?? 0,
      triggerUp,
      roomUpPct: round2((triggerUp / baseClose - 1) * 100),
    });
  }
  return ladder;
}

/**
 * Assesses one symbol. The caller must cut the series after a published severe
 * deviation (the indicator restarts from the next session) and must have dropped
 * sessions without a price limit.
 */
export function assessSevere(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  board: BoardKind,
): SevereAssessment {
  const rule = BOARD_RULES[board];
  const window10 = deviationWindow(stock, index, 10);
  const window30 = deviationWindow(stock, index, 30);
  const up10 = window10 !== null && window10.deviationPct >= rule.severe10dUpPct;
  const down10 = window10 !== null && window10.deviationPct <= rule.severe10dDownPct;
  const up30 = window30 !== null && window30.deviationPct >= rule.severe30dUpPct;
  const down30 = window30 !== null && window30.deviationPct <= rule.severe30dDownPct;
  const threshold: SevereThreshold = up10
    ? 'up10'
    : down10
      ? 'down10'
      : up30
        ? 'up30'
        : down30
          ? 'down30'
          : 'none';
  return { rule, window10, window30, threshold, next: projectNextSession(stock, index, board) };
}

/** Re-export so callers can classify a code without importing board.ts too. */
export { boardKindFor };

export interface HoldRow extends FlatHoldStep {
  /** Limit-up price from the base close. */
  limitUp: number;
  /** Whether a limit-up close on that session would still cross the wall. */
  pierces: boolean;
}

export interface HoldPlan {
  baseClose: number;
  limitUp: number;
  rows: HoldRow[];
  /** Sessions ahead of the base close that must not close at the limit-up price. */
  holdDays: number | null;
  /** Sessions ahead at which a limit-up no longer crosses the wall. */
  freeAt: number | null;
}

/**
 * The countdown a trader actually asks for: given today's close and the
 * limit-up band, how many sessions ahead is a limit-up still dangerous, and on
 * which session ahead does it stop being? `freeAt` counts sessions ahead of the
 * base close, so 3 means "the third session from now is the first free one".
 */
export function holdPlan(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  board: BoardKind,
  limitUp: number,
  steps = 15,
): HoldPlan | null {
  const last = stock[stock.length - 1];
  if (last === undefined) {
    return null;
  }
  const baseClose = last.raw ?? last.close;
  const ladder = flatHoldLadder(stock, index, board, steps);
  if (ladder.length === 0) {
    return null;
  }
  const rows = ladder.map((step) => ({
    ...step,
    limitUp,
    pierces: limitUp >= step.triggerUp,
  }));
  const firstSafe = rows.findIndex((row) => row.limitUp < row.triggerUp);
  return {
    baseClose,
    limitUp,
    rows,
    holdDays: firstSafe < 0 ? null : firstSafe,
    freeAt: firstSafe < 0 ? null : (ladder[firstSafe]?.sessionsAhead ?? null),
  };
}

/**
 * How many ordinary 3-session moves (default ±20%) the symbol already ran inside
 * the trailing `sessions` window. On the main board four same-direction hits in
 * ten sessions are themselves a severe-deviation trigger, so this number decides
 * whether price capping is still the operative question at all.
 */
export function ordinaryHits(
  stock: readonly DailyClose[],
  index: readonly DailyClose[],
  sessions = 10,
  threshold = 20,
): { count: number; dates: string[] } {
  const dates: string[] = [];
  const start = Math.max(3, stock.length - sessions);
  for (let end = start; end < stock.length; end += 1) {
    const window = deviationWindow(stock.slice(0, end + 1), index, 3);
    if (window !== null && window.deviationPct >= threshold) {
      dates.push(stock[end]?.date ?? '');
    }
  }
  return { count: dates.length, dates };
}
