import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  benchmarkIndexFor,
  boardKindFor,
  isIndexLikeCode,
  isMainBoardCode,
  limitPctOf,
  limitUpPrice,
} from '../src/board.ts';

test('classifies codes by board', () => {
  assert.equal(boardKindFor('688981.SH'), 'star');
  assert.equal(boardKindFor('689009.SH'), 'star');
  assert.equal(boardKindFor('300750.SZ'), 'chinext');
  assert.equal(boardKindFor('301029.SZ'), 'chinext');
  assert.equal(boardKindFor('600519.SH'), 'main');
  assert.equal(boardKindFor('000001.SZ'), 'main');
});

test('picks the exchange benchmark, not the popular index', () => {
  assert.equal(benchmarkIndexFor('688981.SH', 'SH'), '000688.SH');
  assert.equal(benchmarkIndexFor('300750.SZ', 'SZ'), '399102.SZ');
  assert.equal(benchmarkIndexFor('600519.SH', 'SH'), '000002.SH');
  assert.equal(benchmarkIndexFor('000001.SZ', 'SZ'), '399107.SZ');
  // The exchange suffix is enough when no explicit exchange is passed.
  assert.equal(benchmarkIndexFor('600519.SH'), '000002.SH');
});

test('recognises index ranges, including benchmarks nobody watches', () => {
  assert.equal(isIndexLikeCode('000001.SH'), true);
  assert.equal(isIndexLikeCode('000300.SH'), true);
  assert.equal(isIndexLikeCode('399006.SZ'), true);
  // The three deviation benchmarks are not in any header list.
  assert.equal(isIndexLikeCode('000002.SH'), true);
  assert.equal(isIndexLikeCode('399107.SZ'), true);
  assert.equal(isIndexLikeCode('399102.SZ'), true);
});

test('keeps stocks and boards out of the index endpoints', () => {
  assert.equal(isIndexLikeCode('600519.SH'), false);
  assert.equal(isIndexLikeCode('688981.SH'), false);
  assert.equal(isIndexLikeCode('000001.SZ'), false);
  assert.equal(isIndexLikeCode('300750.SZ'), false);
  assert.equal(isIndexLikeCode('BK0477'), false);
  assert.equal(isIndexLikeCode('000001'), false);
});

test('separates main-board codes from the growth boards', () => {
  assert.equal(isMainBoardCode('600519.SH'), true);
  assert.equal(isMainBoardCode('601579.SH'), true);
  assert.equal(isMainBoardCode('603232.SH'), true);
  assert.equal(isMainBoardCode('605588.SH'), true);
  assert.equal(isMainBoardCode('000555.SZ'), true);
  assert.equal(isMainBoardCode('002268.SZ'), true);
  assert.equal(isMainBoardCode('003029.SZ'), true);
  assert.equal(isMainBoardCode('300750.SZ'), false);
  assert.equal(isMainBoardCode('688981.SH'), false);
  assert.equal(isMainBoardCode('920092.BJ'), false);
});

test('applies the board price limit and the ST exception', () => {
  assert.equal(limitPctOf('300750.SZ'), 20);
  assert.equal(limitPctOf('688981.SH'), 20);
  assert.equal(limitPctOf('600519.SH'), 10);
  assert.equal(limitPctOf('920092.BJ'), 30);
  assert.equal(limitPctOf('600002.SH', '*ST样本'), 5);
});

test('snaps the limit-up price to the tick', () => {
  assert.equal(limitUpPrice(23.4, '002268.SZ'), 25.74);
  assert.equal(limitUpPrice(10, '600002.SH', '*ST样本'), 10.5);
});
