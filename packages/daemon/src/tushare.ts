/**
 * Minimal Tushare Pro client: only what the severe-deviation scan needs.
 *
 * The bulk endpoints are keyed by trade_date, not by ts_code, because a whole
 * market day comes back in one call — 46 sessions cost ~92 requests instead of
 * one per stock.
 */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULT_BASE_URL = 'https://api.tushare.pro';
const RATE_LIMIT_RETRIES = 5;

export type TushareRow = Record<string, string>;

export interface TushareClientOptions {
  token?: string;
  baseUrl?: string;
  /** Base backoff for 频率超限 retries. */
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
}

/** Token from TUSHARE_TOKEN, else the stock-alert daemon env file. */
export function readToken(): string {
  const fromEnv = process.env.TUSHARE_TOKEN?.trim();
  if (fromEnv) {
    return fromEnv;
  }
  for (const path of [join(homedir(), '.stock-alert/.env'), join(homedir(), '.env')]) {
    try {
      const match = /^TUSHARE_TOKEN=(.+)$/m.exec(readFileSync(path, 'utf8'));
      if (match?.[1] !== undefined) {
        return match[1].trim();
      }
    } catch {
      // try the next location
    }
  }
  throw new Error('TUSHARE_TOKEN is not set and no ~/.stock-alert/.env was found');
}

export const compactDate = (isoDate: string): string => isoDate.replaceAll('-', '');

export const isoDate = (compact: string): string =>
  `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class TushareClient {
  private readonly token: string;

  private readonly baseUrl: string;

  private readonly retryDelayMs: number;

  private readonly fetchImpl: typeof fetch;

  public constructor(options: TushareClientOptions = {}) {
    this.token = options.token ?? readToken();
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.retryDelayMs = options.retryDelayMs ?? 2500;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  public async call(
    apiName: string,
    params: Record<string, string>,
    fields: string,
  ): Promise<TushareRow[]> {
    for (let attempt = 1; attempt <= RATE_LIMIT_RETRIES; attempt += 1) {
      const response = await this.fetchImpl(this.baseUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_name: apiName, token: this.token, params, fields }),
      });
      const payload = (await response.json()) as {
        code: number;
        msg?: string;
        data?: { fields: string[]; items: unknown[][] } | null;
      };
      if (payload.code === 0 && payload.data !== null && payload.data !== undefined) {
        const { fields: names, items } = payload.data;
        return items.map((item) =>
          Object.fromEntries(names.map((name, index) => [name, String(item[index])])),
        );
      }
      if (/频率超限|每分钟|timeout/i.test(payload.msg ?? '')) {
        await sleep(this.retryDelayMs * attempt);
        continue;
      }
      throw new Error(`${apiName} failed: ${payload.code} ${payload.msg ?? ''}`);
    }
    throw new Error(`${apiName} kept hitting the rate limit`);
  }

  /** Open trading dates in [from, to], ascending. */
  public async openDates(from: string, to: string, exchange = 'SSE'): Promise<string[]> {
    const rows = await this.call(
      'trade_cal',
      { exchange, start_date: compactDate(from), end_date: compactDate(to) },
      'cal_date,is_open',
    );
    return rows
      .filter((row) => row.is_open === '1')
      .map((row) => isoDate(row.cal_date ?? ''))
      .sort();
  }

  /** Every stock's close for one trade date. */
  public async closesByDate(date: string): Promise<Map<string, number>> {
    const rows = await this.call('daily', { trade_date: compactDate(date) }, 'ts_code,close');
    return new Map(rows.map((row) => [row.ts_code ?? '', Number(row.close)]));
  }

  /** Every stock's cumulative adjustment factor for one trade date. */
  public async factorsByDate(date: string): Promise<Map<string, number>> {
    const rows = await this.call(
      'adj_factor',
      { trade_date: compactDate(date) },
      'ts_code,adj_factor',
    );
    return new Map(rows.map((row) => [row.ts_code ?? '', Number(row.adj_factor)]));
  }

  public async indexCloses(code: string, from: string, to: string): Promise<Map<string, number>> {
    const rows = await this.call(
      'index_daily',
      { ts_code: code, start_date: compactDate(from), end_date: compactDate(to) },
      'trade_date,close',
    );
    return new Map(rows.map((row) => [isoDate(row.trade_date ?? ''), Number(row.close)]));
  }

  public async closesFor(code: string, from: string, to: string): Promise<Array<{ date: string; close: number }>> {
    const rows = await this.call(
      'daily',
      { ts_code: code, start_date: compactDate(from), end_date: compactDate(to) },
      'trade_date,close',
    );
    return rows
      .map((row) => ({ date: isoDate(row.trade_date ?? ''), close: Number(row.close) }))
      .sort((left, right) => left.date.localeCompare(right.date));
  }

  public async factorsFor(code: string, from: string, to: string): Promise<Map<string, number>> {
    const rows = await this.call(
      'adj_factor',
      { ts_code: code, start_date: compactDate(from), end_date: compactDate(to) },
      'adj_factor,trade_date',
    );
    return new Map(rows.map((row) => [isoDate(row.trade_date ?? ''), Number(row.adj_factor)]));
  }

  public async listedSymbols(): Promise<Array<{ code: string; name: string; listDate: string }>> {
    const rows = await this.call('stock_basic', { list_status: 'L' }, 'ts_code,name,list_date');
    return rows.map((row) => ({
      code: row.ts_code ?? '',
      name: row.name ?? '',
      listDate: isoDate(row.list_date ?? ''),
    }));
  }
}
