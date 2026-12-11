import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TushareClient, compactDate, isoDate, type TushareRow } from '../src/tushare.ts';

interface Payload {
  code: number;
  msg?: string;
  data?: { fields: string[]; items: unknown[][] } | null;
}

interface Recorded {
  api: string;
  params: Record<string, string>;
  fields: string;
}

/** A fetch stand-in that answers by api_name and records the requests. */
function stubFetch(responses: Record<string, Payload | Payload[]>): {
  fetchImpl: typeof fetch;
  requests: Recorded[];
} {
  const requests: Recorded[] = [];
  const queues = new Map<string, Payload[]>(
    Object.entries(responses).map(([api, payload]) => [
      api,
      Array.isArray(payload) ? [...payload] : [payload],
    ]),
  );
  const fetchImpl = (async (_input: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      api_name: string;
      params: Record<string, string>;
      fields: string;
    };
    requests.push({ api: body.api_name, params: body.params, fields: body.fields });
    const queue = queues.get(body.api_name);
    const payload = queue?.shift();
    if (payload === undefined) {
      throw new Error(`no stub payload for ${body.api_name}`);
    }
    return { json: async () => payload } as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

function rows(fields: string[], items: unknown[][]): Payload {
  return { code: 0, msg: 'ok', data: { fields, items } };
}

function client(fetchImpl: typeof fetch, retryDelayMs = 1): TushareClient {
  return new TushareClient({ token: 'test-token', fetchImpl, retryDelayMs });
}

test('formats dates in both directions', () => {
  assert.equal(compactDate('2026-12-10'), '20261210');
  assert.equal(isoDate('20261210'), '2026-12-10');
});

test('posts the documented body and flattens rows', async () => {
  const { fetchImpl, requests } = stubFetch({
    daily: rows(['ts_code', 'close'], [['600519.SH', 1402.8], ['000001.SZ', 12.5]]),
  });
  const closes = await client(fetchImpl).closesByDate('2026-12-10');

  assert.deepEqual([...closes.entries()], [['600519.SH', 1402.8], ['000001.SZ', 12.5]]);
  assert.deepEqual(requests[0], {
    api: 'daily',
    params: { trade_date: '20261210' },
    fields: 'ts_code,close',
  });
});

test('retries a rate-limited call instead of failing', async () => {
  const { fetchImpl, requests } = stubFetch({
    daily: [{ code: 40203, msg: '频率超限', data: null }, rows(['ts_code', 'close'], [['600519.SH', 1]])],
  });
  const closes = await client(fetchImpl).closesByDate('2026-12-10');

  assert.equal(closes.get('600519.SH'), 1);
  assert.equal(requests.length, 2);
});

test('surfaces a non-retryable api error', async () => {
  const { fetchImpl } = stubFetch({ daily: { code: 40203, msg: '没有接口访问权限', data: null } });
  await assert.rejects(() => client(fetchImpl).closesByDate('2026-12-10'), /没有接口访问权限/);
});

test('returns open sessions ascending and skips closed days', async () => {
  const { fetchImpl } = stubFetch({
    trade_cal: rows(
      ['cal_date', 'is_open'],
      [['20261210', 1], ['20261212', 0], ['20261209', 1], ['20261211', 1]],
    ),
  });
  const dates = await client(fetchImpl).openDates('2026-12-09', '2026-12-12');
  assert.deepEqual(dates, ['2026-12-09', '2026-12-10', '2026-12-11']);
});

test('reads adjustment factors per date and per code', async () => {
  const { fetchImpl } = stubFetch({
    adj_factor: rows(['ts_code', 'adj_factor'], [['600519.SH', 8.3056]]),
  });
  const factors = await client(fetchImpl).factorsByDate('2026-12-10');
  assert.equal(factors.get('600519.SH'), 8.3056);
});

test('sorts per-code closes ascending and renames the index field', async () => {
  const { fetchImpl } = stubFetch({
    daily: rows(
      ['ts_code', 'trade_date', 'close'],
      [['600519.SH', '20261210', 1402.8], ['600519.SH', '20261209', 1401.01]],
    ),
    index_daily: rows(
      ['trade_date', 'close'],
      [['20261210', 3830.1883], ['20261209', 3811.7946]],
    ),
  });
  const bars = await client(fetchImpl).closesFor('600519.SH', '2026-12-09', '2026-12-10');
  assert.deepEqual(bars, [
    { date: '2026-12-09', close: 1401.01 },
    { date: '2026-12-10', close: 1402.8 },
  ]);

  const index = await client(fetchImpl).indexCloses('000002.SH', '2026-12-09', '2026-12-10');
  assert.deepEqual([...index.entries()], [
    ['2026-12-10', 3830.1883],
    ['2026-12-09', 3811.7946],
  ]);
});

test('maps listed symbols to code, name and listing date', async () => {
  const { fetchImpl } = stubFetch({
    stock_basic: rows(
      ['ts_code', 'name', 'list_date'],
      [['600519.SH', '贵州茅台', '20010827']],
    ),
  });
  const [symbol] = await client(fetchImpl).listedSymbols();
  assert.deepEqual(symbol, { code: '600519.SH', name: '贵州茅台', listDate: '2001-08-27' });
});

test('flattens numbers that tushare sends as strings', async () => {
  const { fetchImpl } = stubFetch({
    daily: rows(['ts_code', 'close'], [['600519.SH', '1402.8']]),
  });
  const closes = await client(fetchImpl).closesByDate('2026-12-10');
  assert.equal(closes.get('600519.SH'), 1402.8);
});

export type { TushareRow };
