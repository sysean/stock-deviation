import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { logDir } from './config.ts';
import { todayInShanghai } from './time.ts';

type Level = 'info' | 'warn' | 'error';

const SECRETS = [/(Bearer\s+)[A-Za-z0-9._-]+/gi, /(token=)[A-Za-z0-9._-]+/gi];

function redact(text: string): string {
  return SECRETS.reduce((carry, pattern) => carry.replace(pattern, '$1***'), text);
}

export function log(level: Level, message: string, fields?: Record<string, unknown>): void {
  const suffix = fields === undefined ? '' : ` ${JSON.stringify(fields)}`;
  const line = `${new Date().toISOString()} ${level.toUpperCase()} ${redact(message + suffix)}`;
  try {
    mkdirSync(logDir(), { recursive: true });
    appendFileSync(join(logDir(), `deviationd-${todayInShanghai()}.log`), `${line}\n`);
  } catch {
    // logging must never take the daemon down
  }
  const stream = level === 'error' ? process.stderr : process.stdout;
  stream.write(`${line}\n`);
}
