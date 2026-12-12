# stock-deviation

A watcher for A-share **severe abnormal price movement** (严重异常波动). It answers the three questions a trader actually asks:

- Which stocks must be held below a line **today**, and which **tomorrow**?
- Where is that line right now, and how much room is left?
- How many more sessions must the price stay capped before it is free?

The deviation is computed exactly the way the exchanges define it, not the way vendor software approximates it. A nightly whole-market scan produces the shortlists; a minute-by-minute loop tracks the live line for the names that are actually close.

Zero runtime dependencies: Node runs the `.ts` files directly (type stripping), storage is the built-in `node:sqlite`, and there is no build step.

## What it looks like

Desktop: one row per stock, ordered by distance to the line, with the countdown and the free session.

![Desktop dashboard](docs/screenshots/desktop.png)

Phone: the same data as compact cards below 760 px, name and price first, line and head-room underneath.

<img src="docs/screenshots/mobile.png" width="380" alt="Mobile dashboard" />

The today tab carries a second, shorter list below the table: **今日封板 · 明日开卡** — the names
whose quote is on today's limit-up price and whose limit-up on the next session would still reach
that session's line. It is the first two rungs of the hold-down ladder read live, so it answers
"what must I keep down tomorrow" during the session instead of waiting for the 15:05 scan.

## Installation

**Requirements**: Node 22.18+ (24 recommended — `node:sqlite` needs a flag on 22.5 and is built in from 23.4), bash, and a tushare token. There is nothing to install: no dependencies, no build step, Node runs the `.ts` sources directly.

### From a checkout

```bash
git clone https://github.com/sysean/stock-deviation.git
cd stock-deviation
./bin/deviation setup        # copies TUSHARE_TOKEN out of ~/.stock-alert/.env when present
```

Without an existing env file, write the token yourself:

```bash
mkdir -p ~/.stock-deviation
printf 'TUSHARE_TOKEN=your_token\n' > ~/.stock-deviation/.env
chmod 600 ~/.stock-deviation/.env
```

### Put it on your PATH

```bash
npm link                     # or: pnpm link --global
deviation list
```

`bin/deviation` and `bin/deviationd` are four-line bash wrappers — source, not build output. They resolve symlinks, so linking them works from any directory.

### Server install

See [the deployment record](docs/deployment-aliyun.md): systemd units, three layers of keep-alive, a Cloudflare tunnel instead of an opened port, and a go-live checklist.

### Uninstall

```bash
npm unlink -g stock-deviation
rm -rf ~/.stock-deviation    # database, token and logs
```

### Windows

The entry points are bash scripts; use WSL, or call `node packages/cli/src/main.ts` directly.

## Quick start

```bash
deviation scan      # start the daemon and run one whole-market scan (~25s)
deviation list      # today's shortlist with live lines
deviation ui        # dashboard at http://127.0.0.1:19481
```

After that you do not need to touch it: `deviationd` scans once after the close and refreshes the shortlist every minute during the session.

## Commands

| Command | What it does |
|---|---|
| `deviation list [--next] [--json]` | Today's or tomorrow's shortlist |
| `deviation show <code> [--json]` | One stock: window, line, head-room, countdown |
| `deviation hold <code>` | The ladder: the line for each of the next ten sessions |
| `deviation scan` | Trigger a whole-market scan now |
| `deviation watch add\|rm\|ls` | Watchlist |
| `deviation events [--limit N]` | Event history (approaching / breached) |
| `deviation daemon start\|stop\|status` | Background process |
| `deviation ui [--port 19481] [--host 0.0.0.0]` | Dashboard (`--host` to allow phones on the LAN) |
| `deviation passwd [password]` | Rotate the dashboard password, invalidating all sessions |
| `deviation setup` | One-time token copy |

## How the shortlist is built

The list answers one question — **who needs capping from the next session on** — so admission is two hard rules:

```
1. Already breached: out. 10-day deviation >= 100% or 30-day >= 200% means that stock is finished.
2. A limit-up close on the listed session must reach the ten-day line:
   limit-up price >= ten-day line / 1.005
```

The 0.5% is head-room for benchmark drift inside the session, not a "close enough" allowance: a stock 8% below its line stays out today and walks into the list by itself as it approaches.

The limit percentage is 10% on the main board and 20% on ChiNext/STAR, so the rule calibrates itself per board. ST stocks, delisting-phase names, the Beijing exchange (430/83x/87x/88x/920) and listings younger than the window are dropped at the scan entrance.

The sealed-board strip on the today tab is the same rule one session out: rung 1 is the line the
name was admitted on, rung 2 is tomorrow's line, and "封板 today, must cap tomorrow" means rung 2
still pierces on a limit-up. It is not a second indicator, just the next rung of the ladder
(`tomorrowRung`), which is why a name that is sealed but free tomorrow also shows `卡 1 天`.

## The formula

```
cumulative deviation = (end close / close before window start - 1) * 100%
                     - (benchmark end / benchmark before window start - 1) * 100%
```

- Severe: 10 sessions >= +100% or <= -50%; 30 sessions >= +200% or <= -70%
- **Compound, not cumulative**: the anchor is the close *before* the window, so a 10-session window needs 11 closes
- **Anchors are stored, lines are live**: the row keeps the anchor price and the benchmark level, so the line is recomputed against the current index (a benchmark down 0.94% moved today's line by 11 cents)
- **Snap in raw price space**: 0.01 of an adjusted price is not a tick; rounding after rescaling is off by a cent
- Benchmark: main board 000002.SH / 399107.SZ, ChiNext 399102.SZ, STAR 000688.SH. Using 399006 or 399001 shifts the line by more than a yuan
- **Countdown**: from the listed session onward, the first session whose limit-up price stays below that day's line is the free one

## Data and ports

```
~/.stock-deviation/
  deviation.db          SQLite (WAL)
  deviationd.token      control-plane bearer token, 0600
  deviationd.pid
  .env                  TUSHARE_TOKEN / DEVIATION_UI_AUTH / DISCORD_WEBHOOK
  logs/deviationd-YYYY-MM-DD.log
```

Control plane `127.0.0.1:8788` (bearer), dashboard `127.0.0.1:19481`. The daemon owns its database; the CLI and the dashboard never touch it, they go through HTTP.

## Layout

```
packages/core     pure functions: board rules, deviation, lines, ladder, countdown (32 of the 52 tests)
packages/daemon   deviationd: scan, SQLite, live refresh, scheduler, control plane, notifications
packages/cli      deviation: commands, table renderer, dashboard server + static page
bin/              deviation / deviationd entry points
```

Dependencies point one way: `daemon -> core`, `cli -> core`. The CLI never opens the database or a market feed.

## Docs

- [The indicator: rules, implementation, reconciliation](docs/severe-deviation-indicator.md) — where the formula comes from, the anchor traps, per-line reconciliation against a reference tool
- [Deployment on Alibaba Cloud ECS](docs/deployment-aliyun.md) — systemd, Cloudflare tunnel, the iOS login loop, the blocked quote feed, the go-live checklist
- [Capacity and latency measurements](docs/capacity-and-latency.md) — load-test numbers, the cache stampede and its fix, where 400–800 ms comes from

## Tests

```bash
node --disable-warning=ExperimentalWarning --test packages/*/test/*.test.ts
```

## Known limits

- The count path (four same-direction ordinary moves in ten sessions) is counted but does not trigger: it needs an announcement feed to know when the indicator resets
- Announcement-driven reset is manual only; the endpoint is reserved but not wired
- Intraday numbers are estimates; the close is what counts
- Beijing exchange and delisting-phase names are out of scope
- tushare publishes the close well after 15:00; the daemon marks a scan `provisional` and reconciles it in the evening
- The sealed-board strip only covers names already on today's list: a name that limits up from far below the line walks in through the evening scan, which also supersedes the strip after 15:05
- The strip judges "封板" on the live price, so a board that opens intraday (炸板) leaves it immediately
- Limit prices come from the stored raw close, so on an ex-dividend session the exchange's true ceiling differs (the scan's admission has always had this; the strip inherits it)

## License

MIT — see [LICENSE](LICENSE).
