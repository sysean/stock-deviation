import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  BOARD_RULES,
  assessSevere,
  deviationPct,
  deviationWindow,
  flatHoldLadder,
  holdPlan,
  priceForDeviation,
  projectNextSession,
  type DailyClose,
} from '../src/deviation.ts';

/** Ascending series with synthetic but stable dates. */
function series(closes: number[]): DailyClose[] {
  return closes.map((close, index) => ({
    date: `2026-01-${String(index + 1).padStart(2, '0')}`,
    close,
  }));
}

function flatSeries(value: number, length: number): DailyClose[] {
  return series(new Array<number>(length).fill(value));
}

test('a flat benchmark leaves the stock move untouched', () => {
  assert.equal(deviationPct(10, 11, 3000, 3000), 10);
});

test('subtracts the benchmark move from the stock move', () => {
  // +105% on the stock, +5% on the index: the exchange formula gives exactly 100.
  assert.equal(deviationPct(10, 20.5, 3200, 3360), 100);
});

test('is a compound difference, not a sum of daily deviations', () => {
  // Ten consecutive +10% sessions. Summing daily deviations gives 100 and is the
  // mistake retail estimators make; the exchange formula compounds to 159.37%.
  const closes = [10];
  for (let day = 1; day <= 10; day += 1) {
    closes.push(10 * 1.1 ** day);
  }
  const window = deviationWindow(series(closes), flatSeries(3000, closes.length), 10);
  assert.equal(window?.deviationPct, 159.37);
  assert.equal(window?.stockPct, 159.37);
});

test('handles the downside threshold exactly', () => {
  // -55% on the stock, -5% on the index: -50, the severe-deviation floor.
  assert.equal(deviationPct(20, 9, 4000, 3800), -50);
});

test('anchors the window on the close before it', () => {
  const stock = series([10, 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.8, 10.9, 11]);
  const window = deviationWindow(stock, flatSeries(3000, 11), 10);
  assert.equal(window?.anchorDate, '2026-01-01');
  assert.equal(window?.endDate, '2026-01-11');
  assert.equal(window?.anchorClose, 10);
  assert.equal(window?.anchorRaw, 10);
  assert.equal(window?.deviationPct, 10);
});

test('needs one more close than the window length', () => {
  assert.equal(deviationWindow(flatSeries(10, 10), flatSeries(3000, 10), 10), null);
});

test('returns null when the benchmark has no close on a boundary date', () => {
  const stock = flatSeries(10, 11);
  const index = flatSeries(3000, 11).slice(0, 10);
  assert.equal(deviationWindow(stock, index, 10), null);
});

test('uses only the tail of a longer series', () => {
  const stock = series([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  const window = deviationWindow(stock, flatSeries(3000, 11), 3);
  assert.equal(window?.anchorDate, '2026-01-08');
  assert.equal(window?.anchorClose, 8);
  assert.equal(window?.deviationPct, 37.5);
});

test('inverts the formula for both thresholds', () => {
  assert.equal(priceForDeviation(10, 100, 5), 20.5);
  assert.equal(priceForDeviation(20, -50, -5), 9);
});

test('snaps away from the threshold on the tick', () => {
  // 10 * (1 + 100/100) = 20 exactly; the first price that reaches the threshold
  // once the benchmark moves 0.001% is one tick higher.
  assert.equal(priceForDeviation(10, 100, 0.001), 20.01);
});

test('flags the ten-session up threshold and projects tomorrow', () => {
  const closes = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 20.5];
  const index = [3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3360];
  const result = assessSevere(series(closes), series(index), 'main');
  assert.equal(result.threshold, 'up10');
  assert.equal(result.window10?.deviationPct, 100);
  assert.deepEqual(result.next?.ten.triggers, { up: 20.5, down: 5.5 });
});

test('does not flag one tick below the threshold', () => {
  const closes = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 20.49];
  const index = [3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3360];
  const result = assessSevere(series(closes), series(index), 'main');
  assert.equal(result.threshold, 'none');
  assert.equal(result.window10?.deviationPct, 99.9);
  assert.equal(result.next?.ten.triggers.up, 20.5);
});

test('flags the ten-session down threshold', () => {
  const closes = [20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 9];
  const index = [4000, 4000, 4000, 4000, 4000, 4000, 4000, 4000, 4000, 4000, 3800];
  const result = assessSevere(series(closes), series(index), 'main');
  assert.equal(result.threshold, 'down10');
  assert.deepEqual(result.next?.ten.triggers, { up: 39, down: 9 });
});

test('flags the thirty-session threshold when the ten-session one is quiet', () => {
  const closes = [10];
  for (let day = 1; day <= 30; day += 1) {
    closes.push(10 * 1.04 ** day);
  }
  const result = assessSevere(series(closes), flatSeries(3000, closes.length), 'main');
  assert.equal(result.threshold, 'up30');
  assert.equal(result.window30?.deviationPct, 224.34);
  assert.equal(result.window10?.deviationPct, 48.02);
});

test('reports nothing for a short series', () => {
  const result = assessSevere(flatSeries(10, 5), flatSeries(3000, 5), 'main');
  assert.equal(result.threshold, 'none');
  assert.equal(result.window10, null);
  assert.equal(result.next, null);
});

test('reports trigger prices in raw prices, not adjusted ones', () => {
  // Every close carries an adjustment factor of 2: anchor 20 adjusted (=10 raw),
  // end 41 (=20.5 raw). The wall price must come back as 20.5, not 41.
  const adjusted = [20, 20, 20, 20, 20, 20, 20, 20, 20, 20, 41].map((close, index) => ({
    date: `2026-01-${String(index + 1).padStart(2, '0')}`,
    close,
    raw: close / 2,
  }));
  const index = [3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3200, 3360];
  const result = assessSevere(adjusted, series(index), 'main');
  assert.equal(result.window10?.deviationPct, 100);
  // The window itself also reports raw prices, so a UI never shows an adjusted one.
  assert.equal(result.window10?.anchorClose, 20);
  assert.equal(result.window10?.anchorRaw, 10);
  assert.equal(result.window10?.endRaw, 20.5);
  assert.deepEqual(result.next?.ten.triggers, { up: 20.5, down: 5.5 });
});

test('projects against the next session window, whose anchor moves forward', () => {
  // Today's window anchors on 10.00; tomorrow's anchors one session later (11.00),
  // so the wall price is 2 x 11.00, not 2 x 10.00.
  const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const result = assessSevere(series(closes), flatSeries(3000, closes.length), 'main');
  assert.equal(result.window10?.deviationPct, 100);
  assert.equal(result.next?.baseDate, '2026-01-11');
  assert.equal(result.next?.ten.anchorDate, '2026-01-02');
  assert.equal(result.next?.ten.anchorClose, 11);
  assert.equal(result.next?.ten.triggers.up, 22);
  assert.equal(result.next?.ten.roomUpPct, 10);
  assert.equal(result.next?.thirty, null);
});

test('holds the benchmark at the move it already made from the new anchor', () => {
  // Anchor 10, index 3000 -> 3090 (+3%): +100% deviation needs 10 * (2 + 3/100),
  // not 20.00 — the index does not have to retreat to its anchor level.
  const closes = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 20];
  const index = [3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3090];
  const result = assessSevere(series(closes), series(index), 'main');
  assert.equal(result.next?.ten.indexPct, 3);
  assert.equal(result.next?.ten.triggers.up, 20.3);
});

test('the ladder starts at the same wall price as the projection', () => {
  const closes = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 20];
  const index = [3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3090];
  const stock = series(closes);
  const ladder = flatHoldLadder(stock, series(index), 'main', 10);
  assert.equal(ladder[0]?.sessionsAhead, 1);
  assert.equal(ladder[0]?.triggerUp, assessSevere(stock, series(index), 'main').next?.ten.triggers.up);
});

test('a jump keeps counting for ten sessions and is absorbed on the eleventh', () => {
  // The last session jumps 10 -> 20 with a flat benchmark: today's deviation is
  // 100%. Holding flat, it stays inside every window anchored at 10 — nine more
  // sessions — and only stops counting once the jump day becomes the anchor.
  const closes = [10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 20];
  const ladder = flatHoldLadder(series(closes), flatSeries(3000, 11), 'main', 10);
  assert.deepEqual(ladder.map((step) => step.sessionsAhead), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(ladder[0]?.deviationPct, 100);
  assert.equal(ladder[8]?.deviationPct, 100);
  assert.equal(ladder[9]?.deviationPct, 0);
  assert.equal(ladder[9]?.anchorClose, 20);
});

test('a rising anchor raises the tolerated close every session', () => {
  const closes = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const ladder = flatHoldLadder(series(closes), flatSeries(3000, 11), 'main', 4);
  assert.deepEqual(ladder.map((step) => step.triggerUp), [22, 24, 26, 28]);
  assert.equal(ladder[0]?.deviationPct, 81.82);
  assert.equal(ladder[3]?.deviationPct, 42.86);
});

test('returns an empty ladder when a ten-session window does not fit', () => {
  assert.deepEqual(flatHoldLadder(flatSeries(10, 5), flatSeries(3000, 5), 'main', 10), []);
});

test('keeps the board thresholds apart', () => {
  assert.equal(BOARD_RULES.main.ordinary3dPct, 20);
  assert.equal(BOARD_RULES.main.severeHitsIn10d, 4);
  assert.equal(BOARD_RULES.chinext.ordinary3dPct, 30);
  assert.equal(BOARD_RULES.chinext.severeHitsIn10d, 3);
  assert.equal(BOARD_RULES.star.severeHitsIn10d, 3);
  for (const rule of Object.values(BOARD_RULES)) {
    assert.equal(rule.severe10dUpPct, 100);
    assert.equal(rule.severe10dDownPct, -50);
    assert.equal(rule.severe30dUpPct, 200);
    assert.equal(rule.severe30dDownPct, -70);
  }
});

test('the wall is snapped in raw price space, not in adjusted space', () => {
  // 002268 on 2026-12-10: factor 8.6239, next-session anchor 12.27, benchmark
  // 2123.7207 -> 2146.156 (+1.0564%). The first raw tick that reaches +100% is
  // 24.67; snapping after rescaling gives 24.55 or 24.68 depending on rounding.
  const factor = 8.6239;
  const dates = Array.from({ length: 11 }, (_, index) => `2026-11-${String(10 + index).padStart(2, '0')}`);
  const stock: DailyClose[] = dates.map((date, index) => ({
    date,
    close: (index === 10 ? 23.4 : 12.27) * factor,
    raw: index === 10 ? 23.4 : 12.27,
  }));
  const index: DailyClose[] = dates.map((date, offset) => ({
    date,
    close: offset === 10 ? 2146.156 : 2123.7207,
  }));

  const plan = projectNextSession(stock, index, 'main');
  assert.equal(plan?.ten.anchorDate, dates[1]);
  assert.equal(plan?.ten.triggers.up, 24.67);
});

test('holdPlan counts the sessions a limit-up still crosses', () => {
  // Ten flat sessions at 10, then a jump to 20. Capping the base at 20 gives a
  // limit-up of 22, which pierces every rung whose anchor is still 10 (walls of
  // 20) and stops piercing once the anchor itself is 20 (wall of 40).
  const stock: DailyClose[] = [];
  for (let index = 0; index < 10; index += 1) {
    stock.push({ date: `2026-02-${String(index + 1).padStart(2, '0')}`, close: 10 });
  }
  stock.push({ date: '2026-02-11', close: 20 });
  const index: DailyClose[] = stock.map((bar) => ({ date: bar.date, close: 3000 }));

  const plan = holdPlan(stock, index, 'main', 22, 10);
  assert.equal(plan?.rows.length, 10);
  assert.equal(plan?.rows[0]?.pierces, true);
  assert.equal(plan?.rows[9]?.pierces, false);
  assert.equal(plan?.holdDays, 9);
});
