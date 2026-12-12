# The indicator: rules, implementation, reconciliation

Where the formula comes from, how it is implemented, the traps, and the line-by-line reconciliation against a reference tool. Code lives in `packages/core/src/deviation.ts`, tests in `packages/core/test/deviation.test.ts`.

---

## 1. The official rules

### 1.1 Formula

Shanghai Stock Exchange trading rules 5.4.2, verbatim:

> Cumulative deviation = (closing price at the end of the period / closing price before the start of the period − 1) × 100%
>                      − (benchmark level at the end / benchmark level before the start − 1) × 100%
> If the security went ex-dividend or ex-rights inside the period, adjust the closing prices accordingly.

Three things must be right:

- **Compound, not summed.** The anchor is the close *before* the first session of the window, so a 10-session window needs 11 closes.
- **The benchmark also uses the interval form**, not the sum of daily differences.
- **Adjust for ex-dividend.** Using `close × adj_factor` is the most robust way; only ratios matter.

> A 2007 headline is easy to misread as "sum of daily deviations"; it actually describes three window lengths — one day, two days, three days. See [Sina, 2007](https://finance.sina.com.cn/stock/y/20070604/02093656575.shtml).

### 1.2 Combined rules

| Board | Ordinary move (3-day deviation) | Severe: count path | 10 days | 30 days | Benchmark |
|---|---|---|---|---|---|
| Main | ±20% | 4 same-direction in 10 days | +100% / −50% | +200% / −70% | SSE-A / SZSE-A |
| ChiNext | ±30% | 3 same-direction in 10 days | +100% / −50% | +200% / −70% | 399102 |
| STAR | ±30% | 3 same-direction in 10 days | +100% / −50% | +200% / −70% | 000688 |

Sources: [SSE rules 5.4.2 / 6.1.10](https://zcgl.shgsec.com/main/a/20230316/20984.shtml), [STAR FAQ](http://edu.sse.com.cn/tib/poster/c/4864645.pdf), [ChiNext FAQ](http://investor.szse.cn/knowledge/t20200909_581374.html), [SZSE ChiNext disclosure indicators](http://big5.szse.cn/site/cht/investor.szse.cn/thematic/chinext/publicity/foldout/P020200729683859114036.pdf).

The 30-day line is not theoretical: real announcements read "over thirty consecutive sessions from 15 May to 25 June 2026 the cumulative deviation exceeded 200%".

### 1.3 Exclusions and resets

- Sessions without a price limit are excluded (first five days after listing, first day of delisting phase) — **this implementation does not exclude them yet**.
- Suspended sessions have no close: the window simply slides. tushare returns no row for them, which satisfies this for free.
- The indicator restarts from the session after the exchange publishes a severe-deviation announcement — a **hard reset**, not a rolling one. This is not modelled; the caller must cut the series.
- The Beijing exchange has its own rules (30% limit, different benchmark) and is not supported.

---

## 2. Implementation map

| Location | Content |
|---|---|
| `packages/core/src/board.ts` | Board classification, benchmark mapping, `isStockCode` / `isBseCode`, limit prices |
| `packages/core/src/deviation.ts` | Rule table, `deviationPct`, `deviationWindow`, `priceForDeviation`, `assessSevere`, `projectNextSession`, `flatHoldLadder`, `holdPlan`. Pure: no I/O, no clock |
| `packages/daemon/src/tushare.ts` | Bulk fetch by `trade_date` (`daily` / `adj_factor` / `index_daily` / `stock_basic` / `trade_cal`) with rate-limit retries |
| `packages/daemon/src/sina.ts` | Realtime top-up: stocks and indices (GBK, needs a Referer), plus the settled daily bar |
| `packages/daemon/src/scan.ts` | Whole-market scan over all three boards, ST/BSE excluded |
| `packages/*/test/` | 52 tests, all stubbed, no network |

### 2.1 Data surface (measured on a real token)

| Endpoint | Status |
|---|---|
| `daily` / `adj_factor` / `index_daily` / `stock_basic` / `trade_cal` | usable |
| Benchmarks 000002.SH / 399107.SZ / 399102.SZ / 000688.SH | returned by `index_daily` |
| `rt_k` | no permission (40203), not needed |

One whole-market scan: 46 sessions × 2 bulk calls + 4 benchmark calls + `stock_basic` + calendar, roughly 97 requests and 20–28 seconds for 5,500 symbols.

### 2.2 The four things that must be right

1. **Adjustment and presentation are separate.** The formula eats ratios, so `close × adj_factor` is enough; a price shown to a person must be multiplied back by `raw / close`. Otherwise a high-priced name displays a nonsensical adjusted price. `DeviationWindow` carries both `anchorClose` (adjusted) and `anchorRaw` (raw).
2. **The next session's anchor moves one slot forward.** `projectNextSession` takes `stock[n − 10]`, not today's `stock[n − 11]`. Using today's anchor answers "what close today would trigger", which is useless for tomorrow.
3. **The benchmark term is frozen at what has already happened**, not zeroed. "The index does not move tomorrow" means it stays at today's level.
4. **Benchmarks have traps.** ChiNext uses 399102, not 399006; the Shenzhen main board uses 399107, not 399001. Ranges are used instead of a whitelist.

---

## 3. Measured (close of 2026-12-10)

```
code        name        close   dev10    dev30    tomorrow  room    30d line  room
002268.SZ   CETC Net    23.40   +99.87%  +72.25%    24.67   +5.43%    38.30  +63.68%
603232.SH   Geer Soft   23.80   +95.28%  +63.77%    25.85   +8.61%    39.44  +65.71%
000555.SZ   Shenzhou IT 15.21   +81.81%  +58.77%    17.70  +16.37%    27.27  +79.29%
000158.SZ   Changshan    25.40   +74.68% +138.77%    30.70  +20.87%    30.78  +21.18%
003029.SZ   Jida Zhengyuan 24.87 +69.84% +50.27%    30.42  +22.32%    48.26  +94.05%
600410.SH   Huasheng     27.83   +41.41% +151.82%    42.07  +51.17%    32.92  +18.29%
```

`dev10` uses today's window (anchor `n−11`), `tomorrow` uses the next window (anchor `n−10`, benchmark frozen); the two anchors differ and must not be mixed.

---

## 4. Reconciliation against the reference tool (close of 2026-12-10)

| Code | Board | Close | Reference | This implementation | Diff |
|---|---|---|---|---|---|
| 002268.SZ | Main | 23.40 | 24.67 (+5.43%) | 24.67 (+5.43%) | 0 |
| 603232.SH | Main | 23.80 | 25.85 (+8.61%) | 25.85 (+8.61%) | 0 |
| 301316.SZ | ChiNext | 66.20 | 76.91 (+16.18%) | 76.91 (+16.18%) | 0 |
| 300984.SZ | ChiNext | 43.60 | 51.86 (+18.94%) | 51.86 (+18.94%) | 0 |

This also validates the benchmark choice: with 399006 the two ChiNext names would come out at 75.64 / 51.00, off by 1.27 / 0.86 yuan; with 399102 they match to the cent.

Known gap in this reconciliation: one reference row was a Beijing-exchange name with a count-path basis, which this implementation does not cover.

---

## 5. One worked example (002268, close of 2026-12-10)

Closes (`adj_factor` constant at 8.6239 throughout, so raw prices work directly):

```
11-20 11.78   11-23 11.89   11-24 11.71   11-25 11.46   11-26 11.24
11-27 12.27   11-30 13.50   12-01 13.33   12-02 13.97   12-03 15.37
12-04 16.91   12-07 18.60   12-08 20.46   12-09 22.51   12-10 23.40
```

Benchmark 399107: `11-25 1985.2055  11-26 1981.3865  11-27 2123.7207  11-30 2196.9970 … 12-10 2146.1560`

Today: window `11-27 … 12-10`, anchor `11-26` at 11.24.

- stock: 23.40 / 11.24 − 1 = **+108.19%**
- benchmark: 2146.1560 / 1981.3865 − 1 = **+8.32%**
- deviation **99.87%** — 0.13 points short of the line

Tomorrow: window `11-30 … 12-11`, anchor moves to `11-27` at 12.27; benchmark term 2146.1560 / 2123.7207 − 1 = **+1.056%**:

```
(P / 12.27 − 1) × 100 − 1.056 = 100
P = 12.27 × 2.01056 = 24.67     (today's close 23.40, needs +5.43%)
```

Operationally: a **close** at or above 24.67 triggers; touching it intraday does not.

---

## 6. How long a cap lasts

### 6.1 Structure: one big session carries ten

Let D be the big session. Every window ending in D..D+9 still contains it; when the end reaches D+10, D has become the anchor and its move is absorbed. `flatHoldLadder` pins this: with ten sessions at 10 then one at 20 and flat after, the deviation stays 100% for k=1..9 and collapses to 0 at k=10.

### 6.2 Numbers: the tolerated close, session by session

The k-th session ahead is anchored 10+k−1 closes back; the line is `anchor × (2 + benchmark%)`. For 002268 (close 23.40, limit-up 25.74):

```
k   anchor date   anchor   flat dev   line    needed   limit-up pierces?
1   2026-11-27   12.27    89.65     24.67    5.43%    yes
2   2026-11-30   13.50    75.65     26.69   14.06%    no
3   2026-12-01   13.33    76.61     26.52   13.33%    no
4   2026-12-02   13.97    69.37     27.68   18.29%    no
5   2026-12-03   15.37    54.10     30.46   30.17%    no
6   2026-12-04   16.91    36.83     34.08   45.64%    no
7   2026-12-07   18.60    23.19     37.69   61.07%    no
8   2026-12-08   20.46    14.06     40.98   75.13%    no
9   2026-12-09   22.51     2.64     45.32   93.68%    no
10  2026-12-10   23.40     0.00     46.80  100.00%    no
```

Conclusion at that close: one session of capping was enough. The decay is fast because the anchors keep jumping — the window is full of consecutive limit-ups.

### 6.3 Three cautions

1. Every rung assumes the stock is flat in between. If it rises, the anchors do not move but the price does, so the real line is lower than the table.
2. The count path (four same-direction ordinary moves in ten sessions) also rolls on ten days and hard-resets on an announcement. For the names in this table the count was already satisfied, which makes "how many days" moot for them.
3. The 30-day line (+200% / −70%) exists in parallel and is reported next to every row.

### 6.4 Today's sealed board, tomorrow's answer

The question a trader asks at 10:30 is narrower than "who is on the list": *this one is sealed
today — do I have to hold it down tomorrow?* That is rung 1 and rung 2 of the same ladder, and the
dashboard's today tab prints the intersection directly.

- `live.ts#isAtLimitUp` marks a quote sitting on the limit price, compared on the 0.01 grid the
  limit price was snapped to (`limitUpPrice`), so a three-decimal print a hair under the ceiling
  still counts as sealed. A missing quote never counts.
- `service.ts#tomorrowRung('today', ladder)` hands back rung 2, whose `pierces` is exactly "a
  limit-up tomorrow still reaches tomorrow's line".
- The strip is therefore not a second indicator: rung 1 is the line the name was admitted on, so
  "sealed but no cap tomorrow" and `holdDays === 1` are the same statement.
- On the projection list the second rung is the day *after* the listed session. `tomorrowRung`
  returns null there instead of being off by a session, and the UI drops the sealed mark on that tab.

Two limits are worth stating: the strip only sees names already on today's list (a stock that
limits up from far below the line enters through the evening scan, which also supersedes the strip
once it has run), and "封板" is judged on the live price, so a board that opens intraday disappears
from it on the next 5-second refresh.

---

## 7. Test vectors (selected)

| Scenario | Expectation |
|---|---|
| Flat benchmark → deviation equals the stock's compound move | anchor 10 → 11 gives `10` |
| Exactly at 10-day +100% | anchor 10 → 20.50, benchmark +5% gives `100`, threshold `up10` |
| One tick short | anchor 10 → 20.49 gives `99.9`, threshold `none` |
| Compound vs summed | +10% for ten days gives `159.37` (summing gives 100) |
| Downside | −55% against a benchmark at −5% gives `−50`, `down10` |
| 30-day window | +4% for 30 days: 10-day 48.02%, 30-day 224.34% (`up30`) |
| Adjusted series | doubling the whole series leaves the line at `20.50` and `anchorRaw = 10` |
| Next-session anchor | series 10..20: tomorrow's line is `2 × 11 = 22`, not `2 × 10` |
| Benchmark frozen | new anchor 10, benchmark 3000→3090: line `20.30`, not `20.00` |
| Ladder consistency | `ladder[0].triggerUp === projectNextSession(...).ten.triggers.up` |
| Absorption | gap 10→20 then flat: 100% for k=1..9, 0 at k=10 |

Rerun with `node --test packages/*/test/*.test.ts`.

---

## 8. Known sources of error

- Intraday numbers are estimates; only the official close counts.
- tushare publishes the close well after 15:00, and the benchmark later still — hence the realtime top-up.
- One-tick granularity plus continuous benchmark levels mean two tools can differ by a cent at the boundary.
- Benchmark data source differences (total return vs price index).
- Not modelled: first five days after listing, announcement hard reset, the count path, the Beijing exchange.
