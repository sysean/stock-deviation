/**
 * The daemon's brain, kept out of the HTTP layer so it can be driven by the
 * scheduler, the CLI's one-shot scan, or a test.
 */

import { priceForDeviation } from '#core/deviation.ts';
import { limitUpPrice } from '#core/board.ts';
import { computeLive, type LiveRow } from './live.ts';
import { notify, scanMessage } from './notify.ts';
import { runScan, type CandidateRow, type ScanResult } from './scan.ts';
import { fetchQuotes, fetchIndexLevels } from './sina.ts';
import type { Store } from './store.ts';
import { log } from './log.ts';
import { todayInShanghai } from './time.ts';
import type { TushareClient } from './tushare.ts';

export type ListKind = 'today' | 'next';

/** Below this live ten-day deviation a name has stopped being capped today. */
const LIVE_FLOOR = 60;

/** The daemon's own live loop refreshes on a 60s cadence; the cache matches it. */
const LIVE_TTL_MS = 60_000;

export interface LadderRow {
  k: number;
  sessionDate: string;
  anchorDate: string;
  anchorClose: number;
  wall: number;
  roomPct: number;
  pierces: boolean;
}

export interface ListPayload {
  kind: ListKind;
  basis: 'session' | 'projection';
  forDate: string;
  asof: string | null;
  scannedAt: string | null;
  /** Today's bar came from the 15:00 snapshot; tushare's evening pass will replace it. */
  provisional: boolean;
  rows: LiveRow[];
  liveAt: string;
}

/**
 * The rung that answers "must this be capped on the next session". Rungs are
 * labelled from the shortlist's own date, so on the today list the second rung
 * is tomorrow; on the projection list it is the session after tomorrow, which is
 * a different question — hence null instead of a one-session lie.
 */
export function tomorrowRung(kind: ListKind, ladder: readonly LadderRow[]): LadderRow | null {
  return kind === 'today' ? (ladder[1] ?? null) : null;
}

export class DeviationService {
  private scanning = false;

  private liveCache: Map<string, { at: number; row: LiveRow }> = new Map();

  /** In-flight refresh per shortlist, so a burst collapses into one quote request. */
  private readonly inflight = new Map<string, Promise<void>>();

  private readonly store: Store;

  private readonly client: TushareClient;

  private readonly clock: () => Date;

  public constructor(store: Store, client: TushareClient, clock: () => Date = () => new Date()) {
    this.store = store;
    this.client = client;
    this.clock = clock;
  }

  public get scanningNow(): boolean {
    return this.scanning;
  }

  /** Runs the nightly pass and persists the shortlist for the next session. */
  public async scan(options: { onProgress?: (message: string) => void; asof?: string } = {}): Promise<ScanResult> {
    if (this.scanning) {
      throw new Error('a scan is already running');
    }
    this.scanning = true;
    const startedAt = this.clock().toISOString();
    const scanId = this.store.startScan(startedAt);
    try {
      const result = await runScan(this.client, {
        onProgress: options.onProgress,
        // A backfill pins the as-of session; the live snapshot splice only makes
        // sense for the session that just closed.
        asof: options.asof ?? todayInShanghai(this.clock()),
      });
      this.store.finishScan(scanId, result, this.clock().toISOString());
      this.liveCache.clear();
      log('info', 'scan finished', {
        asof: result.asof,
        forDate: result.forDate,
        evaluated: result.evaluated,
      });
      await notify('扫描', '名单已生成', scanMessage(result));
      return result;
    } catch (error) {
      this.store.failScan(scanId, String(error), this.clock().toISOString());
      log('error', 'scan failed', { error: String(error) });
      throw error;
    } finally {
      this.scanning = false;
    }
  }

  /** Which stored shortlist answers "today" or "next". */
  public resolveForDate(kind: ListKind): string | null {
    const today = todayInShanghai(this.clock());
    const dates = this.store.forDates();
    if (kind === 'today') {
      const past = dates.filter((date) => date <= today);
      return past.length > 0 ? (past[past.length - 1] as string) : null;
    }
    const future = dates.filter((date) => date > today);
    return future.length > 0 ? (future[0] as string) : null;
  }

  public async list(kind: ListKind): Promise<ListPayload> {
    const forDate = this.resolveForDate(kind);
    const latest = this.store.latestScan();
    if (forDate === null) {
      return {
        kind,
        basis: kind === 'today' ? 'session' : 'projection',
        forDate: '',
        asof: latest?.asof ?? null,
        scannedAt: latest?.finishedAt ?? null,
        provisional: latest?.provisional ?? false,
        rows: [],
        liveAt: this.clock().toISOString(),
      };
    }
    const candidates = this.store.candidates(forDate);
    await this.fresh(candidates);
    const rows = this.snapshot(candidates);
    const scan = this.store.scanFor(forDate) ?? latest;
    return {
      kind,
      basis: kind === 'today' ? 'session' : 'projection',
      forDate,
      asof: scan?.asof ?? null,
      scannedAt: scan?.finishedAt ?? null,
      provisional: scan?.provisional ?? false,
      rows: rows
        .map((row, offset) => {
          const candidate = candidates[offset];
          if (candidate === undefined) {
            return row;
          }
          const plan = this.ladderFor(candidate, row.price, row.indexLevel);
          const next = tomorrowRung(kind, plan.rows);
          return {
            ...row,
            holdDays: plan.holdDays,
            freeFrom: plan.freeFrom,
            tomorrowWall: next?.wall ?? null,
            tomorrowRoomPct: next?.roomPct ?? null,
            capTomorrow: next === null ? null : next.pierces,
          };
        })
        // The shortlist answers "who must be capped now". A name whose live
        // deviation has fallen off the line (it dumped intraday) is no longer
        // being capped and drops out, which is what the reference tool does too.
        .filter((row) => row.liveDev10 >= LIVE_FLOOR || row.status === 'breached'),
      liveAt: this.clock().toISOString(),
    };
  }

  /**
   * The hold-down ladder rebuilt against the live price: each rung keeps its
   * anchor, only the benchmark and the base close move. This is what makes
   * "还需卡几天" track the price instead of freezing at the scan.
   */
  public ladderFor(
    candidate: CandidateRow,
    basePrice: number,
    indexLevel: number | null,
  ): { rows: LadderRow[]; holdDays: number | null; freeFrom: string | null } {
    const limitUp = limitUpPrice(basePrice, candidate.code, candidate.name);
    const fallback = (candidate.wall10 / candidate.anchor10Close - 1) * 100 - 100;
    const rows: LadderRow[] = candidate.anchors.map((anchor, offset) => {
      const indexPct =
        indexLevel !== null && anchor.indexLevel > 0
          ? (indexLevel / anchor.indexLevel - 1) * 100
          : fallback;
      const wall = priceForDeviation(anchor.close, 100, indexPct);
      return {
        k: offset + 1,
        sessionDate: candidate.sessions[offset] ?? '',
        anchorDate: anchor.date,
        anchorClose: anchor.close,
        wall,
        roomPct: round2((wall / basePrice - 1) * 100),
        pierces: limitUp >= wall,
      };
    });
    // The count is anchored on the shortlist's own date, not on the wall clock:
    // the first rung of the today list is today, the first rung of the next list
    // is the next session. So "卡 N 天" and "解禁日" always agree — the free day is
    // exactly N trading days after the list date. Skipping today after the close
    // made the two columns disagree by a session, which is worse than counting a
    // day that is already settled.
    const firstSafe = rows.findIndex((row) => !row.pierces);
    return {
      rows,
      holdDays: firstSafe < 0 ? null : firstSafe,
      freeFrom: firstSafe < 0 ? null : (candidate.sessions[firstSafe] ?? null),
    };
  }

  public async one(code: string): Promise<(LiveRow & { ladder: LadderRow[] }) | null> {
    const todayList = this.resolveForDate('today');
    const forDate = todayList ?? this.resolveForDate('next');
    if (forDate === null) {
      return null;
    }
    const candidate = this.store.candidate(forDate, code);
    if (candidate === null) {
      return null;
    }
    await this.fresh([candidate]);
    const [row] = this.snapshot([candidate]);
    if (row === undefined) {
      return null;
    }
    const plan = this.ladderFor(candidate, row.price, row.indexLevel);
    const next = todayList === null ? null : (plan.rows[1] ?? null);
    return {
      ...row,
      holdDays: plan.holdDays,
      freeFrom: plan.freeFrom,
      tomorrowWall: next?.wall ?? null,
      tomorrowRoomPct: next?.roomPct ?? null,
      capTomorrow: next === null ? null : next.pierces,
      ladder: plan.rows,
    };
  }

  /** Quotes the candidate set and wears the live benchmark, with a 20s cache. */
  /**
   * Single-flight per shortlist: N browsers arriving in the same instant share
   * one outbound quote request instead of N, which is what a cold cache costs
   * otherwise (measured: 50 parallel viewers 5.6s each, versus one fetch).
   */
  private async ensureFresh(candidates: ReturnType<Store['candidates']>): Promise<void> {
    if (candidates.length === 0) {
      return;
    }
    const key = candidates[0]?.forDate ?? 'none';
    const running = this.inflight.get(key);
    if (running !== undefined) {
      await running;
      return;
    }
    const task = this.fetchInto(candidates).finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, task);
    await task;
  }

  private async fetchInto(candidates: ReturnType<Store['candidates']>): Promise<void> {
    const nowMs = this.clock().getTime();
    const stale = candidates.filter((row) => {
      const cached = this.liveCache.get(`${row.code}:${row.forDate}`);
      return cached === undefined || nowMs - cached.at > LIVE_TTL_MS;
    });
    if (stale.length === 0) {
      return;
    }
    const codes = [...new Set(stale.map((row) => row.code))];
    const benchmarks = new Set<string>();
    for (const row of stale) {
      benchmarks.add(benchmarkFor(row));
    }
    const [quotes, levels] = await Promise.all([
      fetchQuotes(codes),
      fetchIndexLevels([...benchmarks]),
    ]);
    const at = this.clock().getTime();
    for (const row of stale) {
      const quote = quotes.get(row.code);
      if (quote === undefined) {
        continue;
      }
      const live = computeLive(row, quote.price, levels.get(benchmarkFor(row)));
      // Keyed by code *and* for_date: the same code appears in both shortlists
      // with different anchors, and a code-only key serves yesterday's wall.
      this.liveCache.set(`${row.code}:${row.forDate}`, { at, row: live });
    }
  }

  /** Reads the cache, falling back to a placeholder that admits it has no quote. */
  private snapshot(candidates: ReturnType<Store['candidates']>): LiveRow[] {
    return candidates.map((row) => {
      const cached = this.liveCache.get(`${row.code}:${row.forDate}`);
      if (cached !== undefined) {
        return cached.row;
      }
      return computeLive(row, row.prevClose, undefined, 2, true);
    });
  }

  /** Serves whatever is cached and refreshes behind it; only a cold cache blocks. */
  private async fresh(
    candidates: ReturnType<Store['candidates']>,
  ): Promise<void> {
    const warm = candidates.every((row) => this.liveCache.has(`${row.code}:${row.forDate}`));
    if (warm) {
      void this.ensureFresh(candidates).catch((error: unknown) =>
        log('warn', 'background quote refresh failed', { error: String(error) }),
      );
      return;
    }
    await this.ensureFresh(candidates);
  }

  public status(): {
    asof: string | null;
    forDate: string | null;
    scannedAt: string | null;
    universe: number;
    evaluated: number;
    candidates: number;
    watchlist: number;
    scanning: boolean;
    provisional: boolean;
  } {
    const latest = this.store.latestScan();
    const today = this.resolveForDate('today');
    return {
      asof: latest?.asof ?? null,
      forDate: today,
      scannedAt: latest?.finishedAt ?? null,
      universe: latest?.universe ?? 0,
      evaluated: latest?.evaluated ?? 0,
      candidates: today === null ? 0 : this.store.candidates(today).length,
      watchlist: this.store.watchlist().length,
      scanning: this.scanning,
      provisional: latest?.provisional ?? false,
    };
  }
}

/** The benchmark each stored row is measured against. */
const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

function benchmarkFor(row: { code: string }): string {
  const digits = row.code.slice(0, 6);
  if (/^68[89]/.test(digits)) {
    return '000688.SH';
  }
  if (/^30[0-2]/.test(digits)) {
    return '399102.SZ';
  }
  return row.code.endsWith('.SH') ? '000002.SH' : '399107.SZ';
}

export function wallFor(row: { anchor10Close: number; indexAnchor10: number }, indexLevel: number): number {
  return priceForDeviation(row.anchor10Close, 100, (indexLevel / row.indexAnchor10 - 1) * 100);
}
