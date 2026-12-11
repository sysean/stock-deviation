/**
 * The dashboard server: static files plus a narrow read-mostly proxy to the
 * control plane. The browser never sees the token.
 */

import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_BASE } from './client.ts';
import { daemonToken, setting } from '../../daemon/src/config.ts';

const HEADER = 'x-deviation-ui';
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const ASSETS = resolve(fileURLToPath(new URL('../ui', import.meta.url)));
const ALLOWED_PREFIXES = ['list', 'stock', 'status', 'watch', 'events', 'health'];

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

const COOKIE = 'dev_session';

/** Stateless session value: an HMAC keyed by the credential itself, so rotating the password logs everyone out. */
function sessionValue(credential: string): string {
  return createHmac('sha256', digest(credential)).update('deviation-ui').digest('hex');
}

function cookieOf(request: IncomingMessage): string | undefined {
  const raw = request.headers.cookie;
  if (raw === undefined) {
    return undefined;
  }
  for (const part of raw.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE) {
      return rest.join('=');
    }
  }
  return undefined;
}

function sessionValid(request: IncomingMessage, credential: string): boolean {
  const presented = cookieOf(request);
  if (presented === undefined) {
    return false;
  }
  const expected = sessionValue(credential);
  if (presented.length !== expected.length) {
    return false;
  }
  return timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
}

const LOGIN_PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>登录 · 异动监控</title>
<style>
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0e1116;color:#d9e0ea;font:14px/1.6 -apple-system,"PingFang SC",sans-serif}
  form{background:#141922;border:1px solid #1f2632;border-radius:14px;padding:22px;width:min(320px,86vw)}
  h1{margin:0 0 4px;font-size:16px;font-weight:600}
  p{margin:0 0 16px;color:#7b8798;font-size:12px}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid #2a3341;
        background:#0e1116;color:#d9e0ea;font-size:15px}
  button{margin-top:12px;width:100%;padding:10px;border-radius:9px;border:0;background:#35507a;color:#fff;
         font-size:15px;font-weight:500}
  .err{color:#ff5c5c;font-size:12px;margin-top:8px;min-height:16px}
</style></head>
<body><form method="POST" action="/login">
  <h1>严重异常波动</h1><p>输入访问口令</p>
  <input type="password" name="password" autofocus autocomplete="current-password" />
  <button type="submit">进入</button>
  <div class="err">%ERR%</div>
</form></body></html>`;

/**
 * HTTP Basic for the dashboard. The panel shows position-adjacent data, so it
 * must not be readable by whoever guesses the hostname. `DEVIATION_UI_AUTH` is
 * "user:password"; unset means the panel is open, which is only acceptable when
 * it is bound to loopback.
 */
function credential(): string | undefined {
  const value = setting('DEVIATION_UI_AUTH');
  return value === undefined || value === '' ? undefined : value;
}

/** Basic (curl, scripts) or the session cookie the login form sets. */
function authorized(request: IncomingMessage): boolean {
  const expected = credential();
  if (expected === undefined) {
    return true;
  }
  const header = request.headers.authorization;
  if (header !== undefined && header.startsWith('Basic ')) {
    const presented = Buffer.from(header.slice(6), 'base64').toString('utf8');
    if (timingSafeEqual(digest(presented), digest(expected))) {
      return true;
    }
  }
  return sessionValid(request, expected);
}

export interface UiServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

function send(response: ServerResponse, status: number, body: string, type = 'application/json'): void {
  response.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', [HEADER]: '1' });
  response.end(body);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function startUiServer(options: { port: number; host?: string }): Promise<UiServer> {
  const host = options.host ?? '127.0.0.1';

  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', `http://${host}:${options.port}`);
    const method = request.method ?? 'GET';

    // Login form first: a system Basic-auth dialog is what iOS loops on.
    if (method === 'POST' && url.pathname === '/login') {
      const body = await readBody(request);
      const submitted = new URLSearchParams(body).get('password') ?? '';
      const expected = credential();
      const password = expected?.split(':').slice(1).join(':') ?? '';
      if (expected !== undefined && timingSafeEqual(digest(submitted), digest(password))) {
        const secure = request.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
        response.writeHead(303, {
          location: '/',
          'set-cookie': `${COOKIE}=${sessionValue(expected)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${secure}`,
          'cache-control': 'no-store',
          [HEADER]: '1',
        });
        response.end();
        return;
      }
      response.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [HEADER]: '1' });
      response.end(LOGIN_PAGE.replace('%ERR%', '口令不对'));
      return;
    }

    if (!authorized(request)) {
      if (url.pathname.startsWith('/api/')) {
        send(response, 401, JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', [HEADER]: '1' });
      response.end(LOGIN_PAGE.replace('%ERR%', ''));
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const rest = url.pathname.slice('/api/'.length);
      const head = rest.split('/')[0] ?? '';
      if (!ALLOWED_PREFIXES.includes(head)) {
        send(response, 404, JSON.stringify({ error: 'not found' }));
        return;
      }
      if (method !== 'GET') {
        // Same-origin only, checked against the Host the browser actually used, so
        // the panel works the same on 127.0.0.1 and on the LAN address.
        const origin = request.headers.origin;
        const hostHeader = request.headers.host;
        if (origin === undefined || hostHeader === undefined || origin !== `http://${hostHeader}`) {
          send(response, 403, JSON.stringify({ error: 'bad origin' }));
          return;
        }
      }
      try {
        const upstream = await fetch(`${API_BASE}/${rest}${url.search}`, {
          method,
          headers: { authorization: `Bearer ${daemonToken()}` },
        });
        send(response, upstream.status, await upstream.text());
      } catch {
        send(response, 502, JSON.stringify({ error: 'deviationd unreachable' }));
      }
      return;
    }

    const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
    const full = normalize(join(ASSETS, relative));
    const type = CONTENT_TYPES[extname(full)];
    if (!full.startsWith(ASSETS + sep) || type === undefined) {
      send(response, 404, 'Not Found', 'text/plain');
      return;
    }
    try {
      send(response, 200, await readFile(full, 'utf8'), type);
    } catch {
      send(response, 404, 'Not Found', 'text/plain');
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      resolvePromise({
        port: options.port,
        url: `http://${host}:${options.port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
