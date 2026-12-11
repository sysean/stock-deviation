/**
 * Two timers, one loop. After the close it runs the nightly scan once; during the
 * session it refreshes the shortlist every minute and raises the wall events.
 */

import { log } from './log.ts';
import { notify, wallMessage } from './notify.ts';
import type { DeviationService } from './service.ts';
import type { Store } from './store.ts';
import { isAfterClose, isSessionTime, shanghaiParts, shiftDays, todayInShanghai } from './time.ts';
import type { TushareClient } from './tushare.ts';

export interface SchedulerOptions {
  service: DeviationService;
  store: Store;
  client: TushareClient;
  now?: () => Date;
}

/** Inside the session the loop only needs to be finer than the 60s live cadence. */
const IN_SESSION_MS = 15_000;
const LIVE_REFRESH_MS = 60_000;
/** Cap a long idle sleep so a clock jump or a laptop suspend is noticed. */
const MAX_IDLE_MS = 30 * 60_000;

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;

  private stopped = false;

  private lastScanDate: string | null = null;

  private lastLiveAt = 0;

  private nextScanRetryAt = 0;

  private scanDay: string | null = null;

  private tradeDay: { date: string; open: boolean } | null = null;

  private readonly options: SchedulerOptions;

  public constructor(options: SchedulerOptions) {
    this.options = options;
  }

  public start(): void {
    if (this.timer !== null || this.stopped) {
      return;
    }
    this.stopped = false;
    void this.loop();
    log('info', 'scheduler started');
  }

  public stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /**
   * Sleeps until the next moment anything can happen instead of polling: after
   * the close that is the next morning, not a wakeup every fifteen seconds.
   */
  private async loop(): Promise<void> {
    while (!this.stopped) {
      let delay = MAX_IDLE_MS;
      try {
        await this.tick();
        delay = this.nextDelay();
      } catch (error) {
        log('error', 'scheduler tick failed', { error: String(error) });
        delay = 60_000;
      }
      if (this.stopped) {
        break;
      }
      await new Promise<void>((done) => {
        this.timer = setTimeout(done, Math.max(1_000, Math.min(delay, MAX_IDLE_MS)));
      });
    }
  }

  private nextDelay(): number {
    return nextWakeDelay(this.options.now?.() ?? new Date(), {
      scanning: this.options.service.scanningNow,
      scannedToday: this.scanDay === todayInShanghai(this.options.now?.() ?? new Date()),
      openDay: this.tradeDay?.date === todayInShanghai(this.options.now?.() ?? new Date()) ? this.tradeDay.open : null,
      retryAt: this.nextScanRetryAt,
    });
  }

  private async tick(): Promise<void> {
    const now = this.options.now?.() ?? new Date();
    const today = todayInShanghai(now);
    if (!(await this.isOpenDay(today))) {
      return;
    }

    if (isAfterClose(now) && this.scanDay !== today && now.getTime() >= this.nextScanRetryAt) {
      if (this.options.service.scanningNow) {
        return;
      }
      log('info', 'nightly scan due', { today });
      try {
        const result = await this.options.service.scan();
        this.lastScanDate = result.asof;
        if (result.asof === today && !result.provisional) {
          this.scanDay = today;
        } else {
          // Snapshot shortlist is live but provisional; the evening pass replaces
          // today's bar with tushare's official close and its adj_factor.
          const official = Date.parse(`${today}T17:30:00+08:00`);
          this.nextScanRetryAt = Math.max(now.getTime() + 30 * 60_000, official);
          log('info', result.provisional ? 'snapshot shortlist written, reconciling later' : 'scan data lags the day', {
            asof: result.asof,
            today,
          });
        }
      } catch (error) {
        this.nextScanRetryAt = now.getTime() + 10 * 60_000;
        log('error', 'nightly scan failed', { error: String(error) });
      }
      return;
    }

    if (isSessionTime(now) && Date.now() - this.lastLiveAt >= LIVE_REFRESH_MS) {
      this.lastLiveAt = Date.now();
      await this.checkWalls();
    }
  }

  private async checkWalls(): Promise<void> {
    const payload = await this.options.service.list('today');
    if (payload.rows.length === 0) {
      return;
    }
    const today = todayInShanghai();
    const dayStart = `${today}T00:00:00.000Z`;
    for (const row of payload.rows) {
      const kind = row.status === 'breached' ? '越线' : '逼近';
      if (row.status === 'safe') {
        continue;
      }
      if (this.options.store.hasEventSince(kind, row.code, dayStart)) {
        continue;
      }
      this.options.store.appendEvent(kind, row.code, wallMessage(row), new Date().toISOString());
      await notify(kind, `${row.name} ${row.code}`, wallMessage(row));
    }
  }

  /** Cached trade-calendar answer; one request per day, not per tick. */
  private async isOpenDay(date: string): Promise<boolean> {
    if (this.tradeDay?.date === date) {
      return this.tradeDay.open;
    }
    let open: boolean;
    try {
      const dates = await this.options.client.openDates(date, date);
      open = dates.length > 0;
    } catch (error) {
      log('warn', 'trade calendar unavailable, assuming open', { error: String(error) });
      open = true;
    }
    this.tradeDay = { date, open };
    return open;
  }
}

export interface WakeState {
  scanning: boolean;
  scannedToday: boolean;
  openDay: boolean | null;
  retryAt: number;
}

/**
 * How long the loop may sleep before anything can change. Inside the session the
 * only deadline is the 60-second quote refresh; outside it, the next boundary is
 * the open, the close, or tomorrow morning — never a fixed 15-second poll.
 */
export function nextWakeDelay(now: Date, state: WakeState, maxIdleMs = MAX_IDLE_MS): number {
  const today = todayInShanghai(now);
  const at = (day: string, hhmm: string): number => Date.parse(`${day}T${hhmm}:00+08:00`) - now.getTime();
  const cap = (value: number): number => Math.max(1_000, Math.min(value, maxIdleMs));

  if (state.scanning) {
    return 5_000;
  }
  if (state.openDay === false) {
    return cap(at(shiftDays(today, 1), '09:25'));
  }
  if (isSessionTime(now)) {
    return IN_SESSION_MS;
  }
  const { minutes } = shanghaiParts(now);
  if (isAfterClose(now)) {
    if (!state.scannedToday) {
      return IN_SESSION_MS;
    }
    if (state.retryAt > now.getTime()) {
      return cap(state.retryAt - now.getTime());
    }
    return cap(at(shiftDays(today, 1), '09:25'));
  }
  if (minutes < 9 * 60 + 25) {
    return cap(at(today, '09:25'));
  }
  if (minutes < 11 * 60 + 30) {
    return IN_SESSION_MS;
  }
  if (minutes < 13 * 60) {
    return cap(at(today, '13:00'));
  }
  return cap(at(today, '15:02'));
}
