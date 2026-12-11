/** Clock and calendar helpers. Shanghai time only; no other timezone is meaningful here. */

export interface ShanghaiParts {
  date: string;
  hhmm: string;
  minutes: number;
}

export function shanghaiParts(now: Date = new Date()): ShanghaiParts {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);
  const value = (type: string): string => parts.find((part) => part.type === type)?.value ?? '00';
  const hour = Number(value('hour'));
  const minute = Number(value('minute'));
  return {
    date: `${value('year')}-${value('month')}-${value('day')}`,
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    minutes: hour * 60 + minute,
  };
}

export function todayInShanghai(now: Date = new Date()): string {
  return shanghaiParts(now).date;
}

export function shiftDays(isoDate: string, days: number): string {
  // Pure calendar arithmetic: parsing at UTC midnight and slicing the UTC date
  // keeps the result a date, not an instant. Parsing at +08:00 and slicing the
  // UTC date is off by one for any positive shift.
  const base = Date.parse(`${isoDate}T00:00:00Z`);
  return new Date(base + days * 86_400_000).toISOString().slice(0, 10);
}

/** 09:25–11:30 and 13:00–15:00, the window in which live quotes move. */
export function isSessionTime(now: Date = new Date()): boolean {
  const { minutes } = shanghaiParts(now);
  const morning = minutes >= 9 * 60 + 25 && minutes <= 11 * 60 + 30;
  const afternoon = minutes >= 13 * 60 && minutes <= 15 * 60;
  return morning || afternoon;
}

/** The closing auction settles by 15:01; the tape is final a minute later. */
export function isAfterClose(now: Date = new Date()): boolean {
  return shanghaiParts(now).minutes >= 15 * 60 + 2;
}
