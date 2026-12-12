# Deploying to Alibaba Cloud ECS

What it took to move stock-deviation from a laptop onto a cloud host: the target shape, the actual commands, the four things that bit us, and the go-live checklist. Next time, follow this file.

Code: `packages/daemon` (deviationd) and `packages/cli` (deviation + dashboard).

---

## 1. Target shape

```
Alibaba Cloud ECS 203.0.113.10 (Alibaba Cloud Linux 3, x86_64)

  Cloudflare ──(tunnel)──┐
                         ├─ example.com                 → localhost:8080  app nginx
                         └─ stock-deviation.example.com → localhost:19481 deviation-ui

  deviationd.service     127.0.0.1:8788   scan / scheduler / control plane
  deviation-ui.service   127.0.0.1:19481  dashboard (form login)
  /var/lib/deviation/    deviation.db + .env + token + logs
  /opt/node24/           Node 24.11.0 (the system v20 is left alone)
```

Both processes bind **loopback only**. Everything public goes through the Cloudflare tunnel: no security-group changes, no certificates, no ports 80/443, and no ICP filing host checks.

---

## 2. Look before you touch

```bash
ssh root@HOST 'uname -m; head -2 /etc/os-release; free -m | head -2; df -h /
                node -v; nginx -v 2>&1; ss -lntp | head -20
                systemctl list-units --type=service --all | grep -iE "nginx|httpd|caddy"'
```

On this box: system Node **v20.20.2** (too old for `node:sqlite` and for type stripping), nginx running as a standalone `qt-nginx.service` (`-c /etc/nginx/app.conf`, listening on 80/8080/5173), plus a python backend on :8000, mongod, cloudflared and a proxy daemon. **Know what is running before deciding what to touch.**

---

## 3. Node: install alongside, never overwrite

Something else may depend on the system Node 20, so install a separate copy:

```bash
curl -fsSL -o /tmp/node24.tar.xz https://nodejs.org/dist/v24.11.0/node-v24.11.0-linux-x64.tar.xz
mkdir -p /opt/node24 && tar -xJf /tmp/node24.tar.xz -C /opt/node24 --strip-components=1
/opt/node24/bin/node -v
/opt/node24/bin/node -e "const {DatabaseSync}=require('node:sqlite'); new DatabaseSync(':memory:'); console.log('ok')"
```

That second line is mandatory. `node:sqlite` needs `--experimental-sqlite` on 22.5 and is available by default from 23.4 — install the wrong version and the service fails with `Cannot find module 'node:sqlite'`.

If nodejs.org is unreachable, use `https://npmmirror.com/mirrors/node/`; it 302s to a CDN, so `curl -L` is required.

---

## 4. Moving the data: checkpoint first

Copying `deviation.db` under WAL loses the most recent transactions. Stop the service, fold the WAL, then pack:

```bash
# local
./bin/deviation daemon stop
sqlite3 ~/.stock-deviation/deviation.db "PRAGMA wal_checkpoint(TRUNCATE);"

tar czf /tmp/deviation-data.tgz -C ~ \
  .stock-deviation/deviation.db \
  .stock-deviation/deviationd.token \
  .stock-deviation/.env
scp /tmp/deviation-data.tgz root@HOST:/tmp/

# server
useradd --system --create-home --shell /usr/sbin/nologin deviation
mkdir -p /opt/stock-deviation /var/lib/deviation /var/backups/deviation
tar xzf /tmp/deviation-code.tgz -C /opt/stock-deviation
cp /tmp/.stock-deviation/{deviation.db,deviationd.token,.env} /var/lib/deviation/
chown -R deviation:deviation /var/lib/deviation
chmod 700 /var/lib/deviation
chmod 600 /var/lib/deviation/.env /var/lib/deviation/deviationd.token
```

Then **stop the laptop copy**. Two instances double the tushare request rate and fork the data, with no way to say which is which.

---

## 5. systemd: two units, three layers of keep-alive

`/etc/systemd/system/deviationd.service`:

```ini
[Unit]
Description=deviationd - A-share severe abnormal movement watcher
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0        ; belongs in [Unit]; in [Service] it is silently ignored

[Service]
Type=simple
User=deviation
WorkingDirectory=/opt/stock-deviation
Environment=DEVIATION_HOME=/var/lib/deviation
EnvironmentFile=/var/lib/deviation/.env
ExecStart=/opt/node24/bin/node --disable-warning=ExperimentalWarning \
          /opt/stock-deviation/packages/daemon/src/main.ts
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=/var/lib/deviation

[Install]
WantedBy=multi-user.target
```

`deviation-ui.service` is the same, with:

```
ExecStart=/opt/node24/bin/node --disable-warning=ExperimentalWarning /opt/stock-deviation/packages/cli/src/main.ts ui --host 127.0.0.1 --port 19481
```

Each layer covers a different way of dying:

| Failure | Handled by | Delay |
|---|---|---|
| Crash / OOM | `Restart=always` | 5 s |
| Alive but wedged | `deviation-health.timer` hitting `/health` every 2 min, restart on failure | ≤ 2 min |
| Reboot | `systemctl enable` | boot |

Health script (`/usr/local/bin/deviation-health.sh`, token read from the file — never in the unit):

```bash
#!/bin/bash
TOKEN=$(cat /var/lib/deviation/deviationd.token 2>/dev/null)
if ! curl -fsS --max-time 5 -H "authorization: Bearer $TOKEN" http://127.0.0.1:8788/health >/dev/null 2>&1; then
  logger -t deviation-health "health check failed, restarting deviationd"
  systemctl restart deviationd
fi
```

Proof it works: `kill -9 $(systemctl show -p MainPID --value deviationd)`, wait 9 seconds, the pid must have changed and the unit must still be `active`.

---

## 6. The front door is the tunnel, not the security group

The easiest thing to get wrong. The domain does **not** point at the ECS; it points at Cloudflare, and a cloudflared tunnel reaches back to `localhost:8080`. The config says why: the tunnel originates from loopback, never crossing the Alibaba network, so it never trips the ICP filing host check.

```yaml
# /etc/cloudflared/config.yml
tunnel: <TUNNEL_ID>
credentials-file: /root/.cloudflared/<TUNNEL_ID>.json
ingress:
  - hostname: stock-deviation.example.com
    service: http://localhost:19481
  - hostname: example.com
    service: http://localhost:8080
  - hostname: www.example.com
    service: http://localhost:8080
  - service: http_status:404
```

In this order:

```bash
cp /etc/cloudflared/config.yml /etc/cloudflared/config.yml.bak.$(date +%s)
cloudflared tunnel ingress validate
cloudflared tunnel route dns <TUNNEL_ID> stock-deviation.example.com
systemctl restart cloudflared      # no ExecReload in the unit; the site blinks for 2-3s
```

**Remember Cloudflare only proxies specific ports**: HTTP 80/8080/8880/2052/2082/2086/2095, HTTPS 443/2053/2083/2087/2096/8443. A `domain:8090` scheme cannot work — it is refused at the edge.

---

## 7. Authentication: from a Basic dialog to a form and a cookie

The first version used HTTP Basic. The server was correct, but **iOS Safari looped**: the credential dialog appeared again right after submitting. An auto-capitalised username or a mistyped character is enough, and once Safari caches a wrong credential it keeps retrying it.

A login form removes the whole class of problem:

```
GET  /        unauthenticated → 200 + login page (never 401, so no system dialog)
POST /login   form: password=... → correct: 303 + Set-Cookie; wrong: 401 + page with a message
GET  /api/*   unauthenticated → 401 JSON (the page handles it; no dialog)
```

The cookie is stateless, keyed by the credential itself:

```ts
const key   = sha256(credential);                 // DEVIATION_UI_AUTH="user:password"
const value = hmacSha256(key, 'deviation-ui');    // what the browser stores as dev_session
// Set-Cookie: dev_session=...; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000; Secure
```

Three consequences, all wanted: rotating the password logs everyone out; `HttpOnly` keeps it away from page scripts; `Secure` is added when `x-forwarded-proto` says https.

Basic auth is kept for scripts: `curl -u deviation:...` still works.

The password comes from `deviation passwd`: 32 bytes of `/dev/urandom` → base64 → keep alphanumerics → 18 characters, about 107 bits. It is stored as `DEVIATION_UI_AUTH=user:password` in `/var/lib/deviation/.env` (mode 600) and injected through `EnvironmentFile`.

---

## 8. Quote sources: blocked in the cloud, fall back to Tencent

The service that worked on the laptop showed `+0.00%` across the board in the cloud:

```bash
curl -H "Referer: https://finance.sina.com.cn" https://hq.sinajs.cn/list=sz002268
→ Forbidden
```

`hq.sinajs.cn` rejects whole cloud-provider ranges. With no quotes, the code fell back to using the previous close as the current price — self-consistent, and entirely fake.

Two fixes:

- **Tencent fallback**: `https://qt.gtimg.cn/q=sz002268` has an identical layout (`~`-separated, field 4 is the price, field 5 the previous close, indices too). When Sina returns nothing, the process switches over for good.
- **Admit missing data**: `LiveRow.quoteMissing`, so the dashboard prints `—` instead of a fake `+0.00%`.

The same pass fixed the benchmark source: `hq.sinajs.cn` keeps moving after the close (it printed 2126.09 and 2131.90 for the same index on the same afternoon), and 0.27% flipped one stock from 99.94% to 100.21% — from "needs capping" to "already triggered". Benchmarks now come from the settled daily bar, and any scan that had to use a realtime top-up is marked `provisional` and reconciled against tushare's official index at 17:30.

---

## 9. Schedule

Only three cron lines; the real work is inside the process.

| When | What runs | What it does |
|---|---|---|
| Trading day 15:02 | daemon loop | Close scan, produces the next session's shortlist |
| 09:25–11:30 / 13:00–15:00 | daemon loop (15 s tick, 60 s refresh throttle) | Refresh quotes, decide approaching / breached |
| 15:40 Mon–Fri | cron | `VACUUM INTO` backup, 14-day retention |
| 04:00 daily | cron ×2 | Delete old backups, delete old logs |
| Every 2 min | systemd timer | `/health`, restart on failure |

The scheduler does not poll: it computes the next boundary and sleeps until then, capped at 30 minutes as a safety net against suspend or clock jumps. Wake-ups drop from 5,760 a day to about 48.

Backups use `VACUUM INTO`, which never blocks the writer:

```bash
/opt/node24/bin/node /usr/local/bin/deviation-backup.js /var/backups/deviation/deviation-$(date +%F).db
```

```js
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync("/var/lib/deviation/deviation.db");
db.exec(`VACUUM INTO '${process.argv[2]}'`);
db.close();
```

Note the **single quotes** around the path: SQLite treats double quotes as an identifier and fails with `no such column`.

---

## 10. Go-live checklist

Run in order; every line has an expected answer.

```bash
# 1. units and ports
systemctl is-active deviationd deviation-ui                      # active active
ss -lntp | grep -E "8788|19481"                                  # both on 127.0.0.1 only

# 2. control plane
TOKEN=$(cat /var/lib/deviation/deviationd.token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:8788/health
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:8788/status

# 3. quotes are real (price non-empty, changePct not stuck at 0)
curl -s -H "authorization: Bearer $TOKEN" "http://127.0.0.1:8788/list?for=today" | head -c 300

# 4. auth
curl -s -o /dev/null -w '%{http_code}\n' https://HOST/                    # 200 (login page)
curl -s -o /dev/null -w '%{http_code}\n' -X POST -d 'password=WRONG' https://HOST/login   # 401
curl -s -i -X POST -d 'password=RIGHT' https://HOST/login | grep -i set-cookie            # 303 + cookie

# 5. self-healing
kill -9 $(systemctl show -p MainPID --value deviationd); sleep 9
systemctl show -p MainPID --value deviationd                     # a new pid

# 6. the existing site is untouched
curl -s -o /dev/null -w '%{http_code}\n' https://example.com/    # 200
systemctl is-active qt-nginx                                     # active
```

Three failures account for most of the confusion: **everything at 0.00%** (§8, Sina blocking the cloud range), **the tomorrow tab empty** (normal — it appears after the 15:05 scan), **login looping on a phone** (§7, the Basic dialog).

---

## 11. Rollback

```bash
systemctl disable --now deviation-ui deviationd
# remove or comment the tunnel ingress, restore config.yml.bak.*, systemctl restart cloudflared
# back on the laptop: ./bin/deviation daemon start
```

The data carries no forked state — everything in the database is derived from a whole-market scan, and one local run reproduces it.

---

## 12. Runbook

```bash
journalctl -u deviationd -f                      # live log
journalctl -u deviation-ui -n 50                 # dashboard log
ls -lh /var/backups/deviation/                   # backups
sqlite3 /var/lib/deviation/deviation.db ".tables"

# rotate the dashboard password (invalidates every session)
cd /opt/stock-deviation
DEVIATION_HOME=/var/lib/deviation ./bin/deviation passwd           # random, 18 chars
DEVIATION_HOME=/var/lib/deviation ./bin/deviation passwd <secret>  # at least 12 chars
systemctl restart deviation-ui

# forgot it
grep DEVIATION_UI_AUTH /var/lib/deviation/.env

# new tushare token
vim /var/lib/deviation/.env    # TUSHARE_TOKEN=...
systemctl restart deviationd

# backfill one session
curl -s -X POST -H "authorization: Bearer $TOKEN" \
     -H 'content-type: application/json' -d '{"asof":"2026-12-10"}' \
     http://127.0.0.1:8788/scan
```

Small traps worth remembering:

- `tar` preserves the local `600` modes, so the `deviation` user cannot read the code and the service dies with `EACCES`. After unpacking: `chmod -R a+rX /opt/stock-deviation`.
- Under `ProtectSystem=strict`, writing `/var/lib/deviation` requires it in `ReadWritePaths`; otherwise logs and the database both fail.
- Never expose the node process with `--host 0.0.0.0` in the cloud; the panel listens on loopback and the tunnel does the rest.

---

## 13. Shipping a new build

`/opt/stock-deviation` is not a git checkout: it is whatever was last unpacked
there. Ship from a committed revision, not from a working directory — the `._*`
files in the 12-11 tree are AppleDouble forks from a macOS `tar`, which is
exactly the signature of an archive built from a folder instead of a commit.

```bash
# local: the archive is built from HEAD, so nothing untracked or ignored ships
git archive --format=tar.gz -o /tmp/deviation-code.tgz HEAD
scp /tmp/deviation-code.tgz root@HOST:/tmp/

# server: unpack beside the live tree, check it, then swap in two renames
STAMP=$(date +%Y%m%d-%H%M%S)
rm -rf /opt/stock-deviation.new && mkdir -p /opt/stock-deviation.new
tar xzf /tmp/deviation-code.tgz -C /opt/stock-deviation.new
grep -q 'tomorrowRung' /opt/stock-deviation.new/packages/daemon/src/service.ts   # the build you meant
chmod -R a+rX /opt/stock-deviation.new
mv /opt/stock-deviation /opt/stock-deviation.bak.$STAMP
mv /opt/stock-deviation.new /opt/stock-deviation
systemctl restart deviationd deviation-ui
```

Unpacking beside the live tree means a truncated upload or the wrong archive
never gets picked up by `Restart=always`; the swap is two renames, and rollback
is the same two renames in reverse from `/opt/stock-deviation.bak.<stamp>`.

Verify in this order — the point is to see the new field on the wire, not in
the source tree:

```bash
TOKEN=$(cat /var/lib/deviation/deviationd.token)
curl -s -H "authorization: Bearer $TOKEN" http://127.0.0.1:8788/status     # same asof/evaluated as before
curl -s -H "authorization: Bearer $TOKEN" 'http://127.0.0.1:8788/list?for=today' \
  | grep -o '"capTomorrow":[a-z]*' | sort | uniq -c
journalctl -u deviationd -n 5 --no-pager -o cat                            # "deviationd up", no stack trace
curl -s -o /dev/null -w '%{http_code}\n' https://HOST/                     # 200 (login page)
```

The dashboard reads its static files per request, so a browser refresh is
enough for CSS/JS; new API fields need the `deviationd` restart. A code deploy
touches no data: `status` before and after must report the same
`asof`/`forDate`/`evaluated`, and the database's row count must not move.
