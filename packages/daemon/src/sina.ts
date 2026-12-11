/**
 * Sina's free realtime endpoint. Stocks and indices share the same field layout:
 * [name, open, prevClose, price, high, low, ...] — everything we need for a live
 * redline is in the first four fields.
 */

const SINA_URL = 'https://hq.sinajs.cn/list=';

/** "000002.SH" -> "sh000002" */
export function toSinaCode(code: string): string {
  const [digits, exchange] = code.split('.');
  return `${(exchange ?? 'SH').toLowerCase()}${digits ?? ''}`;
}

/**
 * hq.sinajs.cn answers `Forbidden` to whole cloud ranges (the Alibaba Cloud box
 * gets it), so the same fields are also pulled from Tencent's qt feed, which has
 * an identical shape: v_sz002268="51~name~code~price~prevClose~...".
 */
let sinaBlocked = false;

export interface LiveQuote {
  code: string;
  name: string;
  price: number;
  prevClose: number;
}

async function fetchTencent(
  codes: string[],
  fetchImpl: typeof fetch,
): Promise<Map<string, LiveQuote>> {
  const out = new Map<string, LiveQuote>();
  for (let index = 0; index < codes.length; index += 200) {
    const chunk = codes.slice(index, index + 200);
    const response = await fetchImpl(`https://qt.gtimg.cn/q=${chunk.map(toSinaCode).join(',')}`);
    const text = new TextDecoder('gbk').decode(new Uint8Array(await response.arrayBuffer()));
    for (const line of text.split('\n')) {
      const match = /v_(sh|sz)(\d{6})="([^"]*)"/.exec(line);
      if (match === null) {
        continue;
      }
      const fields = (match[3] ?? '').split('~');
      const price = Number(fields[3]);
      const prevClose = Number(fields[4]);
      if (!Number.isFinite(price) || price <= 0) {
        continue;
      }
      const code = `${match[2]}.${(match[1] ?? '').toUpperCase()}`;
      out.set(code, {
        code,
        name: fields[1] ?? '',
        price,
        prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : price,
      });
    }
  }
  return out;
}

async function fetchBatch(
  codes: string[],
  fetchImpl: typeof fetch,
): Promise<Map<string, LiveQuote>> {
  const out = new Map<string, LiveQuote>();
  if (codes.length === 0) {
    return out;
  }
  if (sinaBlocked) {
    return fetchTencent(codes, fetchImpl);
  }
  const response = await fetchImpl(`${SINA_URL}${codes.map(toSinaCode).join(',')}`, {
    headers: { Referer: 'https://finance.sina.com.cn' },
  });
  const buffer = new Uint8Array(await response.arrayBuffer());
  let text: string;
  try {
    text = new TextDecoder('gbk').decode(buffer);
  } catch {
    text = new TextDecoder('latin1').decode(buffer);
  }
  for (const line of text.split('\n')) {
    const match = /hq_str_(sh|sz)(\d{6})="([^"]*)"/.exec(line);
    if (match === null) {
      continue;
    }
    const fields = (match[3] ?? '').split(',');
    const price = Number(fields[3]);
    const prevClose = Number(fields[2]);
    if (!Number.isFinite(price) || price <= 0) {
      continue;
    }
    const code = `${match[2]}.${(match[1] ?? '').toUpperCase()}`;
    out.set(code, {
      code,
      name: fields[0] ?? '',
      price,
      prevClose: Number.isFinite(prevClose) && prevClose > 0 ? prevClose : price,
    });
  }
  if (out.size === 0) {
    sinaBlocked = true;
    return fetchTencent(codes, fetchImpl);
  }
  return out;
}

/** Current levels keyed by exchange-qualified code. */
export async function fetchIndexLevels(
  codes: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, number>> {
  const quotes = await fetchBatch(codes, fetchImpl);
  return new Map([...quotes].map(([code, quote]) => [code, quote.price]));
}

/**
 * The settled daily close from Sina's kline endpoint. `hq.sinajs.cn` is a
 * realtime feed and keeps flapping for a while after the bell (it printed both
 * 2126.09 and 2131.90 for 399107 on the same afternoon); the daily bar is final
 * and is what the deviation must be measured against.
 */
export async function fetchDailyClose(
  code: string,
  date: string,
  fetchImpl: typeof fetch = fetch,
): Promise<number | undefined> {
  const url =
    'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData' +
    `?symbol=${toSinaCode(code)}&scale=240&ma=no&datalen=6`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  const text = await response.text();
  const rows = JSON.parse(text.replace(/'/g, '"')) as Array<{ day: string; close: string }>;
  const bar = rows.find((row) => row.day === date);
  const close = Number(bar?.close);
  return Number.isFinite(close) && close > 0 ? close : undefined;
}

/** Current price and previous close for a basket of stocks. */
export async function fetchQuotes(
  codes: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, LiveQuote>> {
  // Sina caps a single request at a few hundred codes; keep the batches modest.
  const out = new Map<string, LiveQuote>();
  for (let index = 0; index < codes.length; index += 200) {
    const chunk = codes.slice(index, index + 200);
    const batch = await fetchBatch(chunk, fetchImpl);
    for (const [code, quote] of batch) {
      out.set(code, quote);
    }
  }
  return out;
}
