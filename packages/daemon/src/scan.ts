/**
 * The nightly whole-market scan.
 *
 * One pass over every covered A-share: build the adjusted daily series, project
 * the window that will end on the next trading session, and keep the names whose
 * wall a limit-up could reach. The output is the shortlist that the intraday loop
 * then tracks — after this runs there is no more history to fetch until tomorrow.
 */

import {
  benchmarkIndexFor,
  boardKindFor,
  isBseCode,
  isStockCode,
  limitUpPrice,
  type BoardKind,
} from '#core/board.ts';
import {
  deviationWindow,
  holdPlan,
  ordinaryHits,
  projectNextSession,
  type DailyClose,
  type HoldRow,
} from '#core/deviation.ts';
import { fetchDailyClose, fetchIndexLevels, fetchQuotes } from './sina.ts';
import { shiftDays, shanghaiParts } from './time.ts';
import { TushareClient } from './tushare.ts';

export const SCAN_SESSIONS = 46;

export interface CandidateRow {
  forDate: string;
  code: string;
  name: string;
  board: BoardKind;
  /** Close of the session before `forDate`; the denominator of "today's move". */
  prevClose: number;
  limitUp: number;
  anchor10Date: string;
  /** Raw anchor close — wall prices are recomputed from this, never frozen. */
  anchor10Close: number;
  indexAnchor10: number;
  anchor30Date: string | null;
  anchor30Close: number | null;
  indexAnchor30: number | null;
  /** Wall at scan time (benchmark frozen at asof). Recompute intraday. */
  wall10: number;
  wall30: number | null;
  /** Deviation over the window ending on `asof`. */
  dev10: number;
  dev30: number;
  hits10: number;
  holdDays: number | null;
  freeAt: number | null;
  freeFrom: string | null;
  ladder: HoldRow[];
  /** One rung per session ahead: the anchor close and the benchmark level there. */
  anchors: Array<{ date: string; close: number; indexLevel: number }>;
  /** The next trading sessions, so a rung can be named by its date. */
  sessions: string[];
}

export interface ScanResult {
  asof: string;
  forDate: string;
  /** True when today's bar came from the 15:00 snapshot instead of tushare's official close. */
  provisional: boolean;
  universe: number;
  evaluated: number;
  skipped: { st: number; bse: number; newListing: number; short: number; noIndex: number };
  rows: CandidateRow[];
}

export interface ScanOptions {
  /** Last session with data; defaults to the newest date tushare returns. */
  asof?: string;
  sessions?: number;
  onProgress?: (message: string) => void;
  /** Set false to skip the after-close snapshot splice (tests, replays). */
  spliceSnapshot?: boolean;
}

const BENCHMARKS = ['000002.SH', '399107.SZ', '399102.SZ', '000688.SH'];

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

function toSeries(
  dates: string[],
  closes: Map<string, number>,
  factors: Map<string, number>,
): DailyClose[] {
  let carried = 1;
  return dates
    .filter((date) => closes.has(date))
    .map((date) => {
      const raw = closes.get(date) as number;
      // A snapshot-spliced day has no adj_factor of its own; the previous day's
      // factor is the right one except on an ex-dividend day, which the evening
      // reconciliation pass replaces with the official bar anyway.
      const factor = factors.get(date) ?? carried;
      carried = factor;
      return { date, close: raw * factor, raw };
    });
}

async function loadMarket(
  client: TushareClient,
  dates: string[],
  onProgress?: (message: string) => void,
): Promise<{ closes: Map<string, Map<string, number>>; factors: Map<string, Map<string, number>>; usable: string[] }> {
  const closes = new Map<string, Map<string, number>>();
  const factors = new Map<string, Map<string, number>>();
  const usable: string[] = [];
  for (const [index, date] of dates.entries()) {
    const dayCloses = await client.closesByDate(date);
    if (dayCloses.size === 0) {
      onProgress?.(`跳过 ${date}：当日收盘尚未发布`);
      continue;
    }
    usable.push(date);
    for (const [code, close] of dayCloses) {
      const series = closes.get(code) ?? new Map<string, number>();
      series.set(date, close);
      closes.set(code, series);
    }
    for (const [code, factor] of await client.factorsByDate(date)) {
      const series = factors.get(code) ?? new Map<string, number>();
      series.set(date, factor);
      factors.set(code, series);
    }
  }
  return { closes, factors, usable };
}

/**
 * Benchmark closes for the window, topped up from Sina when tushare publishes the
 * index later than the stocks (it does, most days).
 */
async function loadBenchmarks(
  client: TushareClient,
  from: string,
  to: string,
): Promise<{ series: Map<string, Map<string, number>>; toppedUp: boolean }> {
  const out = new Map<string, Map<string, number>>();
  for (const benchmark of BENCHMARKS) {
    out.set(benchmark, await client.indexCloses(benchmark, from, to));
  }
  const missing = BENCHMARKS.filter((benchmark) => !out.get(benchmark)?.has(to));
  let toppedUp = false;
  for (const benchmark of missing) {
    // Prefer the settled daily bar; the realtime feed keeps moving after the bell
    // and a 0.3% swing on the benchmark moves the wall by a tick or two.
    try {
      const close = await fetchDailyClose(benchmark, to);
      if (close !== undefined) {
        out.get(benchmark)?.set(to, close);
        toppedUp = true;
        continue;
      }
    } catch {
      // fall through to the realtime level
    }
    try {
      const levels = await fetchIndexLevels([benchmark]);
      const level = levels.get(benchmark);
      if (level !== undefined) {
        out.get(benchmark)?.set(to, level);
        toppedUp = true;
      }
    } catch {
      // Sina is a top-up; without it the projection just lags a session.
    }
  }
  return { series: out, toppedUp };
}

export async function runScan(client: TushareClient, options: ScanOptions = {}): Promise<ScanResult> {
  const sessions = options.sessions ?? SCAN_SESSIONS;
  const asofHint = options.asof ?? new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const from = shiftDays(asofHint, -240);
  const calendar = await client.openDates(from, asofHint);
  const requested = calendar.slice(-sessions);

  const { closes, factors } = await loadMarket(client, requested, options.onProgress);
  const usable = requested.filter((date) => closes.size > 0 && [...closes.values()].some((map) => map.has(date)));
  const firstDate = usable[0] as string;
  if (firstDate === undefined) {
    throw new Error('tushare returned no daily closes for the requested window');
  }

  // After the close the market's own tape is already final; tushare is not. Splice
  // the 15:00 snapshot in as today's bar so the nightly shortlist exists at 15:05
  // instead of waiting for a publish that sometimes slips past 18:00.
  const today = shanghaiParts().date;
  const minutesNow = shanghaiParts().minutes;
  const lastRequested = requested[requested.length - 1];
  const hasToday = lastRequested !== undefined && usable[usable.length - 1] === lastRequested;
  let provisional = false;
  if (
    options.spliceSnapshot !== false &&
    options.asof === undefined &&
    !hasToday &&
    lastRequested === today &&
    minutesNow >= 15 * 60 &&
    closes.size > 0
  ) {
    options.onProgress?.('tushare 尚未发布今日收盘，改用 15:00 快照拼接');
    const quotes = await fetchQuotes([...closes.keys()]);
    let spliced = 0;
    for (const [code, quote] of quotes) {
      const series = closes.get(code);
      if (series === undefined) {
        continue;
      }
      series.set(today, quote.price);
      spliced += 1;
    }
    if (spliced > 0) {
      usable.push(today);
      provisional = true;
    }
  }
  const asof = usable[usable.length - 1];
  if (asof === undefined) {
    throw new Error('no usable session in the requested window');
  }

  const future = await client.openDates(shiftDays(asof, 1), shiftDays(asof, 60));
  const forDate = future[0];
  if (forDate === undefined) {
    throw new Error('no trading session found after ' + asof);
  }

  options.onProgress?.(`取基准指数 ${firstDate} → ${asof}`);
  const benchmarks = await loadBenchmarks(client, firstDate, asof);
  const indexCloses = benchmarks.series;
  const indexSeries = new Map<string, Map<string, number>>();
  for (const [benchmark, series] of indexCloses) {
    indexSeries.set(benchmark, series);
  }

  options.onProgress?.('取股票列表');
  const symbols = await client.listedSymbols();
  const nameOf = new Map(symbols.map((symbol) => [symbol.code, symbol.name]));
  const listDateOf = new Map(symbols.map((symbol) => [symbol.code, symbol.listDate]));

  const skipped = { st: 0, bse: 0, newListing: 0, short: 0, noIndex: 0 };
  const rows: CandidateRow[] = [];
  let universe = 0;

  for (const [code, closeSeries] of closes) {
    universe += 1;
    if (isBseCode(code)) {
      skipped.bse += 1;
      continue;
    }
    if (!isStockCode(code)) {
      continue;
    }
    const name = nameOf.get(code) ?? '';
    if (/ST/i.test(name) || /退$/.test(name) || name === '') {
      skipped.st += 1;
      continue;
    }
    const listed = listDateOf.get(code);
    if (listed !== undefined && listed > firstDate) {
      skipped.newListing += 1;
      continue;
    }
    const stock = toSeries(usable, closeSeries, factors.get(code) ?? new Map());
    if (stock.length < 32) {
      skipped.short += 1;
      continue;
    }
    const board = boardKindFor(code);
    const benchmark = benchmarkIndexFor(code, code.split('.')[1]);
    const benchmarkSeries = indexSeries.get(benchmark);
    if (benchmarkSeries === undefined) {
      skipped.noIndex += 1;
      continue;
    }
    const index: DailyClose[] = [...benchmarkSeries.entries()]
      .map(([date, close]) => ({ date, close }))
      .sort((left, right) => left.date.localeCompare(right.date));
    if (index.length < 11) {
      skipped.noIndex += 1;
      continue;
    }

    const next = projectNextSession(stock, index, board);
    if (next === null) {
      skipped.short += 1;
      continue;
    }
    const last = stock[stock.length - 1] as DailyClose;
    const prevClose = last.raw ?? last.close;
    const limitUp = limitUpPrice(prevClose, code, name);

    const dev10 = deviationWindow(stock, index, 10)?.deviationPct ?? 0;
    const dev30 = deviationWindow(stock, index, 30)?.deviationPct ?? 0;
    const hits = ordinaryHits(stock, index).count;

    const wall10 = next.ten.triggers.up;
    const wall30 = next.thirty?.triggers.up ?? null;
    const indexAnchor10 = benchmarkSeries.get(next.ten.anchorDate) ?? 0;
    const indexAnchor30 = next.thirty === null ? null : (benchmarkSeries.get(next.thirty.anchorDate) ?? null);

    // Membership is deliberately narrow: the shortlist is "who must be capped on
    // forDate", not "who is anywhere near a wall". Two hard rules:
    //   1. already breached on either line -> out, that name is done;
    //   2. one limit-up close on forDate must reach the ten-day line, give or
    //      take half a percent for benchmark drift inside the session.
    // The thirty-day line never gets a name onto the list by itself; it is only
    // ever reported next to a name that the ten-day line already put there.
    const breached = dev10 >= 100 || dev30 >= 200;
    if (breached) {
      continue;
    }
    if (limitUp * 1.005 < wall10) {
      continue;
    }

    const plan = holdPlan(stock, index, board, limitUp, 10);
    const freeAt = plan?.freeAt ?? null;
    const anchors: CandidateRow['anchors'] = [];
    for (let k = 1; k <= 10; k += 1) {
      const bar = stock[stock.length + k - 11];
      if (bar === undefined) {
        break;
      }
      anchors.push({
        date: bar.date,
        close: bar.raw ?? bar.close,
        indexLevel: benchmarkSeries.get(bar.date) ?? 0,
      });
    }
    rows.push({
      forDate,
      code,
      name,
      board,
      prevClose: round2(prevClose),
      limitUp,
      anchor10Date: next.ten.anchorDate,
      anchor10Close: next.ten.anchorClose,
      indexAnchor10,
      anchor30Date: next.thirty?.anchorDate ?? null,
      anchor30Close: next.thirty?.anchorClose ?? null,
      indexAnchor30,
      wall10,
      wall30,
      dev10,
      dev30,
      hits10: hits,
      holdDays: plan?.holdDays ?? null,
      freeAt,
      freeFrom: freeAt === null ? null : (future[freeAt - 1] ?? null),
      ladder: plan?.rows ?? [],
      anchors,
      sessions: future.slice(0, 10),
    });
  }

  rows.sort((left, right) => left.wall10 / left.prevClose - right.wall10 / right.prevClose);

  return {
    asof,
    forDate,
    // A benchmark that came from the feed instead of tushare's index_daily still
    // deserves the evening reconciliation pass.
    provisional: provisional || benchmarks.toppedUp,
    universe,
    evaluated: rows.length,
    skipped,
    rows,
  };
}
