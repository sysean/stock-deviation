# Capacity and latency measurements

Two sets of measurements taken on the Alibaba Cloud ECS on 2026-12-11: how much concurrency the dashboard carries, and why it responds in hundreds of milliseconds from the same city instead of a few. Every number came out of a command; the scripts are at the end so it can be repeated.

Under test: `deviation-ui` (19481) → proxy → `deviationd` (8788), which is the path a browser actually takes.

---

## 1. Bottom line

**Capacity**: fifty simultaneous viewers are free; a hundred to three hundred open tabs still holds. The ceiling is not CPU or bandwidth — it is three things: the cold-cache stampede (fixed), the 15:02 scan window, and the upstream quote feeds.

**Latency**: the network itself between the city and the ECS is 10 ms, but the domain goes through a Cloudflare tunnel that terminates in Hong Kong, so **each request costs 400–800 ms**. First paint is about half a second to a second; after that the five-second poll runs in the background and is not felt.

---

## 2. Environment

```
Alibaba Cloud ECS (Chengdu)   Alibaba Cloud Linux 3, x86_64
CPU    2 cores                 RAM   1870 MB (~1 GB free)
Node   24.11.0                DB    deviation.db, 96 KB
Entry  Cloudflare tunnel → localhost:19481 → localhost:8788
```

Single-request baseline over loopback, including one proxy hop: **3.3–4.9 ms**. Static `app.js` (5,443 bytes): 4.4 ms.

---

## 3. Concurrency

Fixed concurrency against `/api/list?for=today`.

| Scenario | Requests | Throughput | p50 | p95 | p99 | Errors |
|---|---|---|---|---|---|---|
| Warm cache, 20 × 100 | 2000 | 705–743 req/s | 21–24 ms | 49–55 ms | 82–210 ms | 0 |
| Warm cache, 50 × 1 | 50 | 170 req/s | 230 ms | — | 249 ms | 0 |
| **Cold cache, 50 × 1 (before)** | 50 | 9 req/s | **5647 ms** | 5669 ms | 5674 ms | 0 |
| **Cold cache, 50 × 1 (after)** | 50 | 170 req/s | **230 ms** | 239 ms | 249 ms | 0 |
| Cold cache during the scan | 50 | 11 req/s | 4483 ms | 4486 ms | 4504 ms | 0 |

The "before" row is the most valuable finding of the whole exercise: fifty requests each fetching quotes on their own, serialised into 5.6 seconds. The same scenario after the fix is 230 ms, with everyone sharing one outbound request.

---

## 4. The stampede and its fix

The original `/list` path re-fetched quotes per stock whenever its cache entry expired (20 s), and had **no in-flight de-duplication**. The moment the cache expired, N simultaneous requests each launched their own outbound fetch — the upstream queued, the event loop filled, everybody waited.

Three changes in `packages/daemon/src/service.ts`:

```ts
// 1. one in-flight promise per shortlist; N requests share one fetch
private readonly inflight = new Map<string, Promise<void>>();

// 2. stale-while-revalidate: serve what is cached, refresh behind it, block only when cold
const warm = candidates.every((row) => this.liveCache.has(`${row.code}:${row.forDate}`));
if (warm) { void this.ensureFresh(candidates); return; }
await this.ensureFresh(candidates);

// 3. TTL 20s → 60s, matching the daemon's own refresh cadence
const LIVE_TTL_MS = 60_000;
```

A structural side effect matters more than the latency: **outbound request volume no longer scales with viewers**. Before, a hundred viewers meant hundreds of outbound calls per minute and a rate limit from the provider; now it is one call per shortlist per 60 seconds regardless of audience.

---

## 5. What is left

**The scan window.** The 15:02 whole-market scan (5,586 symbols × 46 sessions) occupies the event loop while parsing JSON; a cold request during it measured 4.5 s. Once a day, acceptable. Removing it entirely means moving the scan into a worker thread or its own process.

**Upstream feeds.** Sina returns 403 to cloud-provider ranges (see [the deployment record](deployment-aliyun.md) §8), so quotes come from Tencent. Both tolerate far more than current usage, but a change that bypasses single-flight — a very eager refresh, or a second instance — hits this wall first.

**One process, one thread.** On two cores Node saturates one. The UI proxy and the daemon are separate processes, each single-threaded. 700 req/s warm is this machine's ceiling.

---

## 6. From throughput to viewers

The dashboard polls every five seconds, so **each open tab is 0.2 req/s**.

```
705 req/s ÷ 0.2 ≈ 3500 tabs (theoretical, unrealistic)
minus 30% head-room, plus the scan-window stalls → keep it at ≤ 100 concurrent viewers
product reality (me and a handful of friends) → 50 tabs is plenty
```

A tab is not a person: one person with three tabs triples the polling. To scale properly, replace polling with SSE — request volume drops two orders of magnitude and a few thousand viewers cost single-digit req/s.

---

## 7. Latency

Same-city is fast; the domain detours.

| Hop | Measured | Method |
|---|---|---|
| Client → ECS public IP | **10 ms** RTT (40 ms first) | `/dev/tcp/HOST/22` handshake timing |
| Client → Cloudflare edge | 46 ms RTT | `ping` on the resolved CF IP |
| ECS → Cloudflare | **198 ms** RTT | `curl -w '%{time_connect}' https://www.cloudflare.com` on the server |
| Full page request (through the tunnel) | 626 / 860 / 1010 ms | `curl -w '%{time_starttransfer}'` |
| Same connection, reuse | 414–800 ms | several URLs in one command |

The actual path:

```
client (Chengdu) ──46ms──▶ Cloudflare Hong Kong (cf-ray: HKG)
                              │
                              │ tunnel, ECS→CF 198ms RTT
                              ▼
                         ECS (Chengdu) → process 3ms → back
```

A round trip through Hong Kong is ~300 ms at best; TLS and jitter take it to 400–800 ms. **A 10 ms same-city link costs 40× because of that one Cloudflare hop.** The 198 ms is Alibaba's international egress: there is no Cloudflare point of presence in Chengdu, so the traffic leaves via Hong Kong or Singapore and comes back.

What it feels like: 0.5–1 s to the login page, another 0.4–0.8 s for the first data, 0.4–0.8 s per tab switch, and nothing noticeable from the background poll.

---

## 8. Getting to tens of milliseconds

| Option | Expected latency | Cost |
|---|---|---|
| Keep the tunnel | 400–800 ms | none |
| Drop the CF proxy, A record to the ECS, TLS on a high port via Let's Encrypt DNS-01 | ~50 ms first, 20–40 ms after | origin exposed, needs its own scanning defence; ports 80/443 are blocked for unfiled domains, so use a high port |
| Run a second daemon on the laptop, read-only | instant | the two copies diverge |

**Current decision: keep it.** The panel is "glance at the list"; polling every five seconds already caps the interaction rate, so half a second of first paint changes nothing. Exposing the origin to buy latency is a bad trade.

---

## 9. Reproducing

Load test (run it on the server, so the public link is not in the measurement):

```bash
cat > /tmp/load.mjs <<'EOF'
const N = Number(process.env.N ?? 20);        // concurrency
const M = Number(process.env.M ?? 100);       // requests per worker
const URL_ = 'http://127.0.0.1:19481/api/list?for=today';
const AUTH = 'Basic ' + Buffer.from('deviation:PASSWORD').toString('base64');
const lat = []; let errors = 0;
const t0 = performance.now();
await Promise.all(Array.from({ length: N }, async () => {
  for (let i = 0; i < M; i += 1) {
    const s = performance.now();
    try {
      const r = await fetch(URL_, { headers: { authorization: AUTH } });
      const body = await r.text();
      if (!r.ok || body.length === 0) errors += 1;
    } catch { errors += 1; }
    lat.push(performance.now() - s);
  }
}));
const secs = (performance.now() - t0) / 1000;
lat.sort((a, b) => a - b);
const q = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))].toFixed(1);
console.log({ total: N * M, rps: Math.round((N * M) / secs), p50: q(0.5), p95: q(0.95), p99: q(0.99), errors });
EOF

N=20 M=100 node /tmp/load.mjs          # warm
systemctl restart deviationd; sleep 22 # cold (wait out the scan, or you measure the scan)
N=50 M=1 node /tmp/load.mjs
```

Latency (from the client):

```bash
# bare RTT to the origin
/usr/bin/time -p bash -c 'exec 3<>/dev/tcp/ECS_IP/22'

# RTT and location of the CF edge
dig +short SUBDOMAIN | head -1 | xargs ping -c 5 -q
curl -s -o /dev/null -D - https://SUBDOMAIN/ | grep -i cf-ray

# end-to-end breakdown
for i in 1 2 3; do
  curl -s -o /dev/null -w 'dns %{time_namelookup} connect %{time_connect} tls %{time_appconnect} ttfb %{time_starttransfer}\n' \
       https://SUBDOMAIN/
done
```

Two traps when repeating this: for the cold-cache test, **wait for the scan to finish** (about 15 s), otherwise you are measuring CPU contention rather than the request path; and the `cf-ray` suffix tells you which edge actually served you — it changes with carrier and time of day, and latency follows it.
