/**
 * Control plane: 127.0.0.1 only, bearer token, read-mostly. The CLI and the
 * dashboard both go through here; neither touches the database directly.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { log } from './log.ts';
import type { ListKind } from './service.ts';
import type { DeviationService } from './service.ts';
import type { Store } from './store.ts';
import { todayInShanghai, isSessionTime } from './time.ts';

export interface ServerOptions {
  port: number;
  token: string;
  service: DeviationService;
  store: Store;
  startedAt: number;
}

export interface RunningServer {
  port: number;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-deviation-ui': '1',
  });
  response.end(text);
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') {
    return {};
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const { service, store, token } = options;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${options.port}`);
    const method = request.method ?? 'GET';

    if (request.headers.authorization !== `Bearer ${token}`) {
      json(response, 401, { error: 'unauthorized' });
      return;
    }

    try {
      if (method === 'GET' && url.pathname === '/health') {
        json(response, 200, {
          ok: true,
          pid: process.pid,
          uptimeSec: Math.round((Date.now() - options.startedAt) / 1000),
          session: isSessionTime(),
          today: todayInShanghai(),
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/status') {
        json(response, 200, { ...service.status(), live: isSessionTime() });
        return;
      }

      if (method === 'GET' && url.pathname === '/list') {
        const kind = (url.searchParams.get('for') === 'next' ? 'next' : 'today') as ListKind;
        json(response, 200, await service.list(kind));
        return;
      }

      if (method === 'GET' && url.pathname.startsWith('/stock/')) {
        const code = decodeURIComponent(url.pathname.slice('/stock/'.length)).toUpperCase();
        const row = await service.one(code);
        json(response, row === null ? 404 : 200, row ?? { error: 'not-in-list' });
        return;
      }

      if (method === 'GET' && url.pathname === '/watch') {
        json(response, 200, { codes: store.watchlist() });
        return;
      }

      if (method === 'POST' && url.pathname === '/watch') {
        const body = await readBody(request);
        const code = String(body.code ?? '').toUpperCase();
        if (code === '') {
          json(response, 400, { error: 'code required' });
          return;
        }
        store.addWatch(code, body.name === undefined ? null : String(body.name), new Date().toISOString());
        json(response, 201, { ok: true, code });
        return;
      }

      if (method === 'DELETE' && url.pathname.startsWith('/watch/')) {
        const code = decodeURIComponent(url.pathname.slice('/watch/'.length)).toUpperCase();
        store.removeWatch(code);
        json(response, 200, { ok: true });
        return;
      }

      if (method === 'POST' && url.pathname === '/scan') {
        if (service.scanningNow) {
          json(response, 409, { error: 'scan-in-progress' });
          return;
        }
        const body = await readBody(request);
        const asof = typeof body.asof === 'string' ? body.asof : undefined;
        json(response, 202, { ok: true, started: true, asof: asof ?? 'today' });
        void service
          .scan({ asof })
          .catch((error: unknown) => log('error', 'manual scan failed', { error: String(error) }));
        return;
      }

      if (method === 'GET' && url.pathname === '/events') {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        json(response, 200, { events: store.events(Number.isFinite(limit) ? limit : 50) });
        return;
      }

      json(response, 404, { error: 'not-found' });
    } catch (error) {
      log('error', 'request failed', { path: url.pathname, error: String(error) });
      json(response, 500, { error: String(error) });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, '127.0.0.1', () => {
      resolve({
        port: options.port,
        close: () =>
          new Promise<void>((done) => {
            (server as Server).close(() => done());
          }),
      });
    });
  });
}
