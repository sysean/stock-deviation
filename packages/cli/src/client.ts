import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, daemonToken, pidPath } from '../../daemon/src/config.ts';

export const API_BASE = `http://127.0.0.1:${DEFAULT_PORT}`;

export class ApiError extends Error {
  public readonly status: number;

  public constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 120_000,
): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${daemonToken()}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  const payload = text === '' ? {} : (JSON.parse(text) as T);
  if (!response.ok) {
    throw new ApiError(response.status, text);
  }
  return payload as T;
}

export function daemonMainPath(): string {
  return fileURLToPath(new URL('../../daemon/src/main.ts', import.meta.url));
}

export function livePid(): number | undefined {
  try {
    const raw = readFileSync(pidPath(), 'utf8').trim();
    return /^\d+$/.test(raw) ? Number(raw) : undefined;
  } catch {
    return undefined;
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function healthy(): Promise<boolean> {
  try {
    await api('GET', '/health', undefined, 2000);
    return true;
  } catch {
    return false;
  }
}

/** Starts `deviationd` detached and waits for its control plane. */
export async function ensureDaemon(): Promise<{ pid: number; started: boolean }> {
  if (await healthy()) {
    return { pid: livePid() ?? 0, started: false };
  }
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', daemonMainPath()],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await sleep(250);
    if (await healthy()) {
      return { pid: child.pid ?? 0, started: true };
    }
  }
  throw new Error('deviationd did not come up; see ~/.stock-deviation/logs/');
}
