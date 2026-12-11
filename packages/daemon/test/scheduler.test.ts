import assert from 'node:assert/strict';
import { test } from 'node:test';

import { nextWakeDelay } from '../src/scheduler.ts';

const at = (iso: string): Date => new Date(iso);
const base = { scanning: false, scannedToday: true, openDay: true, retryAt: 0 };

test('sleeps until the open when the session has not started', () => {
  const now = at('2026-12-11T07:00:00+08:00');
  assert.equal(nextWakeDelay(now, base, 24 * 3_600_000), 2 * 3_600_000 + 25 * 60_000);
});

test('polls faster than the 60s quote refresh inside the session', () => {
  const now = at('2026-12-11T10:00:00+08:00');
  assert.equal(nextWakeDelay(now, base, 3_600_000), 15_000);
});

test('after the close a finished scan idles until tomorrow', () => {
  const now = at('2026-12-11T15:30:00+08:00');
  // capped by maxIdle, never a 15 second spin
  assert.equal(nextWakeDelay(now, base, 30 * 60_000), 30 * 60_000);
});

test('after the close an unfinished scan fires at once', () => {
  const now = at('2026-12-11T15:30:00+08:00');
  assert.equal(nextWakeDelay(now, { ...base, scannedToday: false }, 30 * 60_000), 15_000);
});

test('a provisional scan holds the wake-up until the reconciliation', () => {
  const now = at('2026-12-11T15:30:00+08:00');
  const retryAt = at('2026-12-11T17:30:00+08:00').getTime();
  assert.equal(nextWakeDelay(now, { ...base, retryAt }, 24 * 3_600_000), 2 * 3_600_000);
});

test('a holiday idles a day at a time', () => {
  const now = at('2026-12-12T10:00:00+08:00');
  assert.equal(nextWakeDelay(now, { ...base, openDay: false }, 3_600_000), 3_600_000);
});
