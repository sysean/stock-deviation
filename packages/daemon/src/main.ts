import { unlinkSync, writeFileSync } from 'node:fs';
import { DEFAULT_PORT, daemonToken, dbPath, ensureDataDir, pidPath, tushareToken } from './config.ts';
import { log } from './log.ts';
import { Scheduler } from './scheduler.ts';
import { startServer } from './server.ts';
import { DeviationService } from './service.ts';
import { Store } from './store.ts';
import { TushareClient } from './tushare.ts';

const startedAt = Date.now();

async function main(): Promise<void> {
  ensureDataDir();
  const store = new Store(dbPath());
  const client = new TushareClient({ token: tushareToken() });
  const service = new DeviationService(store, client);

  if (process.argv.includes('--scan-once')) {
    log('info', 'scan-once');
    const result = await service.scan({ onProgress: (message) => log('info', message) });
    console.log(
      `asof ${result.asof} → 名单 ${result.forDate}：全市场 ${result.universe}，入选 ${result.evaluated}`,
    );
    for (const row of result.rows.slice(0, 20)) {
      console.log(
        `  ${row.code} ${row.name}  收 ${row.prevClose.toFixed(2)}  墙 ${row.wall10.toFixed(2)}  ` +
          `偏离 ${row.dev10.toFixed(2)}%  卡 ${row.holdDays ?? '?'} 天  解禁 ${row.freeFrom ?? '—'}`,
      );
    }
    store.close();
    return;
  }

  const token = daemonToken();
  const server = await startServer({
    port: DEFAULT_PORT,
    token,
    service,
    store,
    startedAt,
  });
  writeFileSync(pidPath(), `${process.pid}\n`, { mode: 0o600 });

  const scheduler = new Scheduler({ service, store, client });
  scheduler.start();
  log('info', 'deviationd up', { port: server.port, pid: process.pid });

  const shutdown = async (signal: string): Promise<void> => {
    log('info', 'shutting down', { signal });
    scheduler.stop();
    await server.close().catch(() => undefined);
    try {
      unlinkSync(pidPath());
    } catch {
      // already gone
    }
    store.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  log('error', 'fatal', { error: String(error) });
  process.exit(1);
});
