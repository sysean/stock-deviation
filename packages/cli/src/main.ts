#!/usr/bin/env node
/**
 * `deviation` — the command line client. Talks HTTP to `deviationd` only; it
 * never opens the database or the market feeds itself.
 */

import { api, ensureDaemon, isAlive, livePid, healthy } from './client.ts';
import { pct, renderTable, shTime } from './render.ts';
import { startUiServer } from './ui-server.ts';
import { DEFAULT_UI_PORT } from '../../daemon/src/config.ts';
import type { ListPayload } from '../../daemon/src/service.ts';
import type { LiveRow } from '../../daemon/src/live.ts';
import type { LadderRow } from '../../daemon/src/service.ts';

interface Flags {
  json: boolean;
  next: boolean;
  force: boolean;
  port?: number;
  limit?: number;
  host?: string;
  autostart: boolean;
}

function parse(argv: string[]): { command: string[]; flags: Flags } {
  const flags: Flags = { json: false, next: false, force: false, autostart: true };
  const command: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') flags.json = true;
    else if (arg === '--next') flags.next = true;
    else if (arg === '--force') flags.force = true;
    else if (arg === '--no-autostart') flags.autostart = false;
    else if (arg === '--port') {
      index += 1;
      flags.port = Number(argv[index]);
    } else if (arg === '--host') {
      index += 1;
      flags.host = argv[index];
    } else if (arg === '--limit') {
      index += 1;
      flags.limit = Number(argv[index]);
    } else if (arg !== undefined) command.push(arg);
  }
  return { command, flags };
}

const STATUS_LABEL: Record<string, string> = { safe: '', near: '逼近', breached: '已越线' };

function listRows(rows: LiveRow[], payload: ListPayload): string[][] {
  return rows.map((row) => [
    row.code,
    row.name,
    row.quoteMissing ? '—' : row.price.toFixed(2),
    // On the projection list prevClose is today's close, so "today's move" is not
    // a meaningful column; the wall and the head-room are.
    row.quoteMissing || payload.basis === 'projection' ? '—' : pct(row.changePct),
    row.wall10.toFixed(2),
    pct(row.redlinePct),
    // A price move, not a deviation-space difference: 现价 × (1 + 余量) = 红线.
    pct(row.roomPct),
    row.holdDays === null ? '?' : String(row.holdDays),
    row.holdDays === 0 || row.freeFrom === null ? '—' : row.freeFrom.slice(5),
    // The sealed-board mark only means something on the list whose day is today.
    [payload.kind === 'today' && row.atLimitUp ? '封板' : '', STATUS_LABEL[row.status] ?? '']
      .filter(Boolean)
      .join(' '),
  ]);
}

function renderList(payload: ListPayload): string {
  const header =
    `名单 ${payload.forDate || '（空）'}` +
    (payload.asof === null ? '' : ` · 数据截至 ${payload.asof}`) +
    (payload.scannedAt === null ? '' : ` · 扫描 ${shTime(payload.scannedAt)}`) +
    (payload.provisional ? ' · 15:00 快照（待 tushare 校订）' : '');
  if (payload.rows.length === 0) {
    const why =
      payload.kind === 'next'
        ? '明日名单在今晚收盘扫描后生成（15:05 左右）'
        : '还没有名单，先跑一次 deviation scan';
    return `${header}\n（${why}）`;
  }
  const table = renderTable(
    [
      { title: '代码' },
      { title: '名称' },
      { title: '现价', align: 'right' },
      { title: '涨幅', align: 'right' },
      { title: '红线', align: 'right' },
      { title: '红线涨幅', align: 'right' },
      { title: '余量', align: 'right' },
      { title: '卡几天', align: 'right' },
      { title: '解禁' },
      { title: '' },
    ],
    listRows(payload.rows, payload),
  );
  return `${header}\n\n${table}`;
}

async function main(): Promise<void> {
  const { command, flags } = parse(process.argv.slice(2));
  const [first, second, third] = command;

  if (first === undefined || first === 'help' || first === '--help') {
    console.log(`deviation — 严重异常波动监控

  deviation list [--next] [--json]     今日 / 明日名单（含实时红线）
  deviation show <code> [--json]       单只详情：窗口、红线、卡几天
  deviation hold <code> [--json]       卡几天阶梯
  deviation scan [--force]             立刻跑一次全市场扫描
  deviation watch add <code>           自选
  deviation watch rm <code>
  deviation watch ls
  deviation setup                      从 ~/.stock-alert/.env 拷一次 token
  deviation passwd [口令]              设置面板口令（不给参数则随机生成）
  deviation daemon start|stop|status
  deviation ui [--port ${DEFAULT_UI_PORT}]    本地面板
  deviation events [--limit 20]        事件历史`);
    return;
  }

  if (first === 'passwd') {
    // 面板口令：写进 DEVIATION_HOME/.env，重启 deviation-ui 生效。
    // cookie 的签名密钥由口令派生，换口令等于让所有已登录的浏览器下线。
    const { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { randomBytes } = await import('node:crypto');
    const { join } = await import('node:path');
    const { DATA_DIR } = await import('../../daemon/src/config.ts');
    const provided = command[1];
    const password =
      provided ?? randomBytes(24).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 18);
    if (password.length < 12) {
      throw new Error('口令至少 12 位；不给参数会自动生成 18 位随机串');
    }
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    const envPath = join(DATA_DIR, '.env');
    const lines = existsSync(envPath) ? readFileSync(envPath, 'utf8').split('\n') : [];
    const next = lines.filter((line) => !line.startsWith('DEVIATION_UI_AUTH='));
    if (next.length > 0 && next[next.length - 1] === '') {
      next.pop();
    }
    next.push(`DEVIATION_UI_AUTH=deviation:${password}`);
    writeFileSync(envPath, `${next.join('\n')}\n`, { mode: 0o600 });
    chmodSync(envPath, 0o600);
    console.log(`已写入 ${envPath}`);
    console.log(`新口令：${password}`);
    console.log('生效：systemctl restart deviation-ui（所有已登录的浏览器会掉线）');
    return;
  }

  if (first === 'setup') {
    // One-time bridge: copy the tushare token out of stock-alert's env file.
    // After this the two tools share nothing at runtime.
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import('node:fs');
    const { homedir } = await import('node:os');
    const { join } = await import('node:path');
    const home = process.env.DEVIATION_HOME ?? join(homedir(), '.stock-deviation');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const target = join(home, '.env');
    if (existsSync(target)) {
      console.log(`已存在 ${target}，未覆盖`);
      return;
    }
    const shares = [join(homedir(), '.stock-alert/.env')];
    let token: string | undefined;
    for (const candidate of shares) {
      if (!existsSync(candidate)) continue;
      token = /^TUSHARE_TOKEN=(.+)$/m.exec(readFileSync(candidate, 'utf8'))?.[1]?.trim();
      if (token !== undefined) break;
    }
    if (token === undefined) {
      throw new Error('没有找到 TUSHARE_TOKEN，请手工写入 ' + target);
    }
    writeFileSync(target, `TUSHARE_TOKEN=${token}\n`, { mode: 0o600 });
    console.log(`已写入 ${target}（TUSHARE_TOKEN 已拷贝一份，之后不再读取 stock-alert）`);
    return;
  }

  if (first === 'daemon') {
    if (second === 'start') {
      const { pid, started } = await ensureDaemon();
      console.log(started ? `已启动 deviationd (pid=${pid})` : `已在运行 (pid=${pid})`);
      return;
    }
    if (second === 'stop') {
      const pid = livePid();
      if (pid === undefined || !isAlive(pid)) {
        console.log('未运行');
        return;
      }
      process.kill(pid, 'SIGTERM');
      console.log(`已停止 (pid=${pid})`);
      return;
    }
    if (second === 'status') {
      if (!(await healthy())) {
        console.log('未运行');
        return;
      }
      const status = await api<Record<string, unknown>>('GET', '/status');
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    throw new Error('usage: deviation daemon start|stop|status');
  }

  if (first === 'scan') {
    if (!flags.autostart && !(await healthy())) {
      throw new Error('deviationd is not running');
    }
    await ensureDaemon();
    await api('POST', '/scan', { force: flags.force });
    console.log('扫描已开始，完成后会打印名单；立刻查看用 deviation list --next');
    return;
  }

  await ensureDaemon();

  if (first === 'list') {
    const payload = await api<ListPayload>('GET', `/list?for=${flags.next ? 'next' : 'today'}`);
    if (flags.json) {
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(renderList(payload));
    return;
  }

  if (first === 'show' || first === 'hold') {
    const code = (second ?? '').toUpperCase();
    if (code === '') {
      throw new Error('usage: deviation show <code>');
    }
    const row = await api<LiveRow & { ladder: LadderRow[] }>('GET', `/stock/${encodeURIComponent(code)}`);
    if (flags.json) {
      console.log(JSON.stringify(row, null, 2));
      return;
    }
    if (first === 'hold') {
      if (row.ladder.length === 0) {
        console.log(`${row.code} ${row.name} 没有阶梯数据`);
        return;
      }
      const table = renderTable(
        [
          { title: 'k', align: 'right' },
          { title: '交易日' },
          { title: '锚点日' },
          { title: '锚点', align: 'right' },
          { title: '红线', align: 'right' },
          { title: '可涨', align: 'right' },
          { title: '涨停穿线' },
        ],
        row.ladder.map((step) => [
          String(step.k),
          step.sessionDate.slice(5),
          step.anchorDate.slice(5),
          step.anchorClose.toFixed(2),
          step.wall.toFixed(2),
          pct(step.roomPct),
          step.pierces ? '穿' : '不穿',
        ]),
      );
      console.log(`${row.code} ${row.name}  收 ${row.price.toFixed(2)}  涨停 ${row.limitUp.toFixed(2)}\n${table}`);
      return;
    }
    console.log(
      [
        `${row.code} ${row.name}  ${row.board}  名单 ${row.forDate}`,
        `现价 ${row.price.toFixed(2)}（${pct(row.changePct)}）  昨收 ${row.prevClose.toFixed(2)}  涨停 ${row.limitUp.toFixed(2)}${row.atLimitUp ? ' · 封板' : ''}`,
        `红线 ${row.wall10.toFixed(2)}（${pct(row.redlinePct)}）  余量 ${pct(row.roomPct)}  锚点 ${row.anchor10Date}`,
        ...(row.tomorrowWall === null
          ? []
          : [
              `明日红线 ${row.tomorrowWall.toFixed(2)}（余量 ${pct(row.tomorrowRoomPct)}）  ${
                row.capTomorrow ? '明日再一个涨停仍穿线，明日必须开卡' : '明日涨停已不穿线'
              }`,
            ]),
        `10日偏离 ${row.dev10.toFixed(2)}%  30日偏离 ${row.dev30.toFixed(2)}%  10日内同向异动 ${row.hits10} 次`,
        row.holdDays === null
          ? '卡几天：未知'
          : row.holdDays === 0
            ? '卡几天：0，按现价起算一个涨停也够不到红线'
            : `卡几天：${row.holdDays} 个交易日（从名单日算），${row.freeFrom ?? '—'} 起单日涨停不穿线`,
      ].join('\n'),
    );
    return;
  }

  if (first === 'watch') {
    if (second === 'ls') {
      const payload = await api<{ codes: Array<{ code: string; name: string | null }> }>('GET', '/watch');
      console.log(payload.codes.length === 0 ? '（空）' : payload.codes.map((row) => `${row.code} ${row.name ?? ''}`).join('\n'));
      return;
    }
    const code = (third ?? '').toUpperCase();
    if (code === '') {
      throw new Error('usage: deviation watch add|rm <code>');
    }
    if (second === 'add') {
      await api('POST', '/watch', { code });
      console.log(`已加入自选 ${code}`);
      return;
    }
    if (second === 'rm') {
      await api('DELETE', `/watch/${encodeURIComponent(code)}`);
      console.log(`已移除 ${code}`);
      return;
    }
    throw new Error('usage: deviation watch add|rm|ls');
  }

  if (first === 'events') {
    const payload = await api<{ events: Array<{ ts: string; kind: string; code: string | null; message: string }> }>(
      'GET',
      `/events?limit=${flags.limit ?? 20}`,
    );
    console.log(
      payload.events
        .map((event) => `${event.ts.slice(0, 16).replace('T', ' ')} [${event.kind}] ${event.code ?? ''} ${event.message.split('\n')[0] ?? ''}`)
        .join('\n') || '（空）',
    );
    return;
  }

  if (first === 'ui') {
    const host = flags.host ?? '127.0.0.1';
    const server = await startUiServer({ port: flags.port ?? DEFAULT_UI_PORT, host });
    console.log(`面板已启动 ${server.url}`);
    if (host === '0.0.0.0') {
      console.log('监听所有网卡：手机与电脑同一 Wi-Fi，用本机局域网 IP + 端口访问');
    }
    return;
  }

  throw new Error(`unknown command: ${first}`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
