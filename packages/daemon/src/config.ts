import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Everything this daemon owns lives under one directory; nothing is shared. */
export const DATA_DIR = process.env.DEVIATION_HOME ?? join(homedir(), '.stock-deviation');

export const DEFAULT_PORT = Number(process.env.DEVIATION_PORT ?? 8788);
export const DEFAULT_UI_PORT = Number(process.env.DEVIATION_UI_PORT ?? 19481);

export function ensureDataDir(): void {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  mkdirSync(join(DATA_DIR, 'logs'), { recursive: true, mode: 0o700 });
}

export function dbPath(): string {
  return join(DATA_DIR, 'deviation.db');
}

export function tokenPath(): string {
  return join(DATA_DIR, 'deviationd.token');
}

export function pidPath(): string {
  return join(DATA_DIR, 'deviationd.pid');
}

export function logDir(): string {
  return join(DATA_DIR, 'logs');
}

/** Reads KEY=VALUE pairs from the data dir's .env, without overriding the real environment. */
export function readEnvFile(): Record<string, string> {
  const path = join(DATA_DIR, '.env');
  if (!existsSync(path)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match?.[1] !== undefined) {
      out[match[1]] = (match[2] ?? '').trim();
    }
  }
  return out;
}

export function setting(name: string): string | undefined {
  return process.env[name]?.trim() || readEnvFile()[name];
}

export function tushareToken(): string {
  const token = setting('TUSHARE_TOKEN');
  if (!token) {
    throw new Error(`TUSHARE_TOKEN is not set (${join(DATA_DIR, '.env')})`);
  }
  return token;
}

export function discordWebhook(): string | undefined {
  return setting('DISCORD_WEBHOOK') || undefined;
}

/** The control-plane token, created on first use with 0600. */
export function daemonToken(): string {
  const path = tokenPath();
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length > 0) {
      return existing;
    }
  }
  const token = randomBytes(24).toString('hex');
  writeFileSync(path, `${token}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return token;
}
