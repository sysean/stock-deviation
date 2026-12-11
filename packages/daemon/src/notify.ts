import { discordWebhook } from './config.ts';
import { log } from './log.ts';
import { shanghaiParts } from './time.ts';
import type { LiveRow } from './live.ts';

function stamp(): string {
  const { date, hhmm } = shanghaiParts();
  return `${date.slice(5)} ${hhmm}`;
}

/** One line per event, shaped like the thing a trader reads at a glance. */
export function wallMessage(row: LiveRow): string {
  const diff = (row.roomPct >= 0 ? '+' : '') + row.roomPct.toFixed(2);
  const hold = row.holdDays === null ? '卡住天数未知' : row.holdDays === 0 ? '今日起解禁' : `还需卡 ${row.holdDays} 天`;
  return [
    `${row.name} ${row.code}  ${row.price.toFixed(2)}（${row.changePct >= 0 ? '+' : ''}${row.changePct.toFixed(2)}%）`,
    `红线 ${row.wall10.toFixed(2)}（${row.redlinePct >= 0 ? '+' : ''}${row.redlinePct.toFixed(2)}%）· 余量 ${diff}% · ${hold}${row.freeFrom === null ? '' : `（${row.freeFrom.slice(5)} 起）`}`,
    `10日偏离 ${row.dev10.toFixed(2)}% · 30日 ${row.dev30.toFixed(2)}% · 10日同向异动 ${row.hits10} 次`,
  ].join('\n');
}

export function scanMessage(summary: {
  asof: string;
  forDate: string;
  universe: number;
  evaluated: number;
}): string {
  return `扫描完成 ${summary.asof} → 名单 ${summary.forDate.slice(5)}，全市场 ${summary.universe} 只，入选 ${summary.evaluated} 只`;
}

async function postDiscord(text: string): Promise<void> {
  const url = discordWebhook();
  if (url === undefined) {
    return;
  }
  try {
    await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text }),
    });
  } catch (error) {
    log('warn', 'discord delivery failed', { error: String(error) });
  }
}

export async function notify(kind: string, title: string, body: string): Promise<void> {
  const text = `**[${kind}] ${title}**\n${body}`;
  log('info', `notify ${kind}`, { title });
  console.log(`\n${stamp()} ${text.replace(/\n/g, '\n  ')}\n`);
  await postDiscord(text);
}
