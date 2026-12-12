import assert from 'node:assert/strict';
import { test } from 'node:test';

import { computeLive, isAtLimitUp } from '../src/live.ts';
import { tomorrowRung, type LadderRow } from '../src/service.ts';
import type { CandidateRow } from '../src/scan.ts';

/**
 * A main-board name whose ten-day anchor is 10.00 and whose benchmark has not
 * moved: the wall is exactly 20.00, the ceiling 11.00.
 */
const row: CandidateRow = {
  forDate: '2026-12-11',
  code: '600000.SH',
  name: '样本',
  board: 'main',
  prevClose: 10,
  limitUp: 11,
  anchor10Date: '2026-11-26',
  anchor10Close: 10,
  indexAnchor10: 1000,
  anchor30Date: null,
  anchor30Close: null,
  indexAnchor30: null,
  wall10: 20,
  wall30: null,
  dev10: 5,
  dev30: 0,
  hits10: 0,
  holdDays: 1,
  freeAt: 2,
  freeFrom: '2026-12-14',
  ladder: [],
  anchors: [],
  sessions: ['2026-12-11', '2026-12-14'],
};

const rung = (k: number, pierces: boolean): LadderRow => ({
  k,
  sessionDate: `2026-12-1${k + 3}`,
  anchorDate: `2026-11-2${k + 3}`,
  anchorClose: 10,
  wall: 20,
  roomPct: 81.82,
  pierces,
});

test('a quote on the ceiling counts as sealed, a tick under does not', () => {
  assert.equal(isAtLimitUp(11, 11), true);
  assert.equal(isAtLimitUp(11.0, 11), true);
  assert.equal(isAtLimitUp(10.99, 11), false);
  assert.equal(isAtLimitUp(Number.NaN, 11), false);
});

test('the live row flags a sealed board and leaves the tomorrow rung to the ladder', () => {
  const sealed = computeLive(row, 11, 1000);
  assert.equal(sealed.atLimitUp, true);
  assert.equal(sealed.wall10, 20);
  assert.equal(sealed.roomPct, 81.82);
  // computeLive has no ladder, so a tomorrow answer here would be invented.
  assert.equal(sealed.tomorrowWall, null);
  assert.equal(sealed.tomorrowRoomPct, null);
  assert.equal(sealed.capTomorrow, null);
});

test('a name off the ceiling is not sealed', () => {
  assert.equal(computeLive(row, 10.99, 1000).atLimitUp, false);
});

test('a missing quote never reads as a sealed board', () => {
  const blank = computeLive(row, row.prevClose, undefined, 2, true);
  assert.equal(blank.quoteMissing, true);
  assert.equal(blank.atLimitUp, false);
});

test('tomorrow is the second rung of the today list and nothing on the projection list', () => {
  assert.equal(tomorrowRung('today', [rung(1, true), rung(2, true)])?.k, 2);
  assert.equal(tomorrowRung('today', [rung(1, true), rung(2, false)])?.pierces, false);
  // The projection list starts tomorrow, so its second rung is the day after.
  assert.equal(tomorrowRung('next', [rung(1, true), rung(2, true)]), null);
  assert.equal(tomorrowRung('today', [rung(1, true)]), null);
  assert.equal(tomorrowRung('today', []), null);
});
