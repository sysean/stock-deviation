/**
 * The intraday half: one stored candidate + two live numbers (price, benchmark)
 * in, one row of "how far is it from the wall right now" out. No history, no
 * network — this is the only computation the 60-second loop runs.
 */

import { limitPctOf } from '#core/board.ts';
import { priceForDeviation } from '#core/deviation.ts';
import type { CandidateRow } from './scan.ts';

export type LiveStatus = 'safe' | 'near' | 'breached';

export interface LiveRow {
  code: string;
  name: string;
  board: string;
  forDate: string;
  anchor10Date: string;
  prevClose: number;
  price: number;
  /** Percent from prevClose, e.g. 4.91. */
  changePct: number;
  /** Wall recomputed with the live benchmark; NaN when the anchor is unusable. */
  wall10: number;
  wall30: number | null;
  /** Percent move to the wall, e.g. 4.96. */
  redlinePct: number;
  redlinePct30: number | null;
  /** Head-room to the wall in percent, e.g. 0.05. */
  roomPct: number;
  limitUp: number;
  limitUpPct: number;
  dev10: number;
  dev30: number;
  hits10: number;
  holdDays: number | null;
  freeFrom: string | null;
  status: LiveStatus;
  /** Wall as frozen by the nightly scan, for comparison. */
  scanWall10: number;
  /** Benchmark level the wall was recomputed from. */
  indexLevel: number | null;
  /** Head-room in percentage points: redlinePct - changePct. */
  spacePp: number;
  /** A limit-up from the current price; after a big drop this falls behind the wall. */
  limitUpNow: number;
  /** False once even a limit-up from here cannot reach the wall. */
  reachable: boolean;
  /** The ten-day deviation recomputed at the live price. */
  liveDev10: number;
  /** No usable quote arrived; price/change are placeholders, not a flat day. */
  quoteMissing: boolean;
  /** The quote is sitting on today's limit-up price — the name is sealed (封板). */
  atLimitUp: boolean;
  /**
   * Tomorrow's wall, on the today list only: the rung one session ahead. Null on
   * the projection list, where the second rung is the day *after* the listed one
   * and calling it "tomorrow" would be off by a session.
   */
  tomorrowWall: number | null;
  /** Head-room to `tomorrowWall` from the current price, in percent. */
  tomorrowRoomPct: number | null;
  /**
   * A limit-up close on the next session would still reach that session's wall,
   * so the name must be held below the line from the next session on. Null when
   * there is no next rung to answer with.
   */
  capTomorrow: boolean | null;
}

const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/**
 * Whether a quote sits on the limit-up price. The feed prints a board price
 * exactly, so the comparison is on the 0.01 grid the limit price was snapped to;
 * a three-decimal print a hair under the ceiling still counts as sealed.
 */
export function isAtLimitUp(price: number, limitUp: number): boolean {
  return Number.isFinite(price) && Number.isFinite(limitUp) && round2(price) >= round2(limitUp);
}

export function computeLive(
  row: CandidateRow,
  price: number,
  indexLevel: number | undefined,
  nearPct = 2,
  quoteMissing = false,
): LiveRow {
  const liveIndexPct =
    indexLevel !== undefined && row.indexAnchor10 > 0
      ? (indexLevel / row.indexAnchor10 - 1) * 100
      : (row.wall10 / row.anchor10Close - 1) * 100 - 100;

  const wall10 = round2(priceForDeviation(row.anchor10Close, 100, liveIndexPct));
  const wall30 =
    row.anchor30Close !== null && row.indexAnchor30 !== null && indexLevel !== undefined
      ? round2(
          priceForDeviation(
            row.anchor30Close,
            200,
            (indexLevel / row.indexAnchor30 - 1) * 100,
          ),
        )
      : null;

  const changePct = round2((price / row.prevClose - 1) * 100);
  const redlinePct = round2((wall10 / row.prevClose - 1) * 100);
  const roomPct = round2((wall10 / price - 1) * 100);
  const status: LiveStatus = price >= wall10 ? 'breached' : roomPct <= nearPct ? 'near' : 'safe';
  // A limit-up from *here*, not from the previous close: a name that fell 13%
  // today is no longer cappable even though last night's wall still sits above it.
  const limitUpNow = round2(price * (1 + limitPctOf(row.code, row.name) / 100));

  return {
    code: row.code,
    name: row.name,
    board: row.board,
    forDate: row.forDate,
    anchor10Date: row.anchor10Date,
    prevClose: row.prevClose,
    price,
    changePct,
    wall10,
    wall30,
    redlinePct,
    redlinePct30:
      wall30 === null ? null : round2((wall30 / row.prevClose - 1) * 100),
    roomPct,
    limitUp: row.limitUp,
    limitUpPct: round2((row.limitUp / row.prevClose - 1) * 100),
    dev10: row.dev10,
    dev30: row.dev30,
    hits10: row.hits10,
    holdDays: row.holdDays,
    freeFrom: row.freeFrom,
    status,
    scanWall10: row.wall10,
    indexLevel: indexLevel ?? null,
    spacePp: round2(redlinePct - changePct),
    limitUpNow,
    reachable: limitUpNow >= wall10,
    liveDev10: round2((price / row.anchor10Close - 1) * 100 - liveIndexPct),
    quoteMissing,
    atLimitUp: !quoteMissing && isAtLimitUp(price, row.limitUp),
    // Filled by the service, which owns the ladder: the rung depends on the
    // shortlist the row came from, not on the quote.
    tomorrowWall: null,
    tomorrowRoomPct: null,
    capTomorrow: null,
  };
}
