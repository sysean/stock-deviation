/**
 * Local SQLite store (node:sqlite, no native build). One file, four tables, and
 * no other process is allowed to open it — the daemon owns it outright.
 */

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { CandidateRow, ScanResult } from './scan.ts';
import type { HoldRow } from '#core/deviation.ts';

export interface ScanSummary {
  asof: string;
  forDate: string;
  provisional: boolean;
  finishedAt: string;
  universe: number;
  evaluated: number;
  skipped: Record<string, number>;
}

export interface StoredEvent {
  id: string;
  code: string | null;
  kind: string;
  message: string;
  ts: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS scans (
  id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  asof TEXT,
  for_date TEXT,
  universe INTEGER,
  evaluated INTEGER,
  skipped TEXT,
  ok INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  provisional INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS candidates (
  for_date TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  board TEXT NOT NULL,
  prev_close REAL NOT NULL,
  limit_up REAL NOT NULL,
  anchor10_date TEXT NOT NULL,
  anchor10_close REAL NOT NULL,
  index_anchor10 REAL NOT NULL,
  anchor30_date TEXT,
  anchor30_close REAL,
  index_anchor30 REAL,
  wall10 REAL NOT NULL,
  wall30 REAL,
  dev10 REAL NOT NULL,
  dev30 REAL NOT NULL,
  hits10 INTEGER NOT NULL,
  hold_days INTEGER,
  free_at INTEGER,
  free_from TEXT,
  ladder TEXT NOT NULL,
  anchors TEXT NOT NULL,
  sessions TEXT NOT NULL,
  scan_at TEXT NOT NULL,
  PRIMARY KEY (for_date, code)
);
CREATE INDEX IF NOT EXISTS idx_candidates_for_date ON candidates (for_date);
CREATE TABLE IF NOT EXISTS watchlist (
  code TEXT PRIMARY KEY,
  name TEXT,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  code TEXT,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  ts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events (ts DESC);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

interface CandidateDbRow {
  for_date: string;
  code: string;
  name: string;
  board: string;
  prev_close: number;
  limit_up: number;
  anchor10_date: string;
  anchor10_close: number;
  index_anchor10: number;
  anchor30_date: string | null;
  anchor30_close: number | null;
  index_anchor30: number | null;
  wall10: number;
  wall30: number | null;
  dev10: number;
  dev30: number;
  hits10: number;
  hold_days: number | null;
  free_at: number | null;
  free_from: string | null;
  ladder: string;
  anchors: string;
  sessions: string;
  scan_at: string;
}

export class Store {
  private readonly db: DatabaseSync;

  public constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Additive migrations only: CREATE TABLE IF NOT EXISTS does not widen a table. */
  private migrate(): void {
    const columns = this.db.prepare('PRAGMA table_info(scans)').all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === 'provisional')) {
      this.db.exec('ALTER TABLE scans ADD COLUMN provisional INTEGER NOT NULL DEFAULT 0');
    }
  }

  public close(): void {
    this.db.close();
  }

  public startScan(startedAt: string): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO scans (id, started_at) VALUES (?, ?)')
      .run(id, startedAt);
    return id;
  }

  public finishScan(id: string, result: ScanResult, finishedAt: string): void {
    const scanAt = finishedAt;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM candidates WHERE for_date = ?').run(result.forDate);
      const insert = this.db.prepare(`INSERT INTO candidates (
        for_date, code, name, board, prev_close, limit_up,
        anchor10_date, anchor10_close, index_anchor10,
        anchor30_date, anchor30_close, index_anchor30,
        wall10, wall30, dev10, dev30, hits10,
        hold_days, free_at, free_from, ladder, anchors, sessions, scan_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const row of result.rows) {
        insert.run(
          row.forDate,
          row.code,
          row.name,
          row.board,
          row.prevClose,
          row.limitUp,
          row.anchor10Date,
          row.anchor10Close,
          row.indexAnchor10,
          row.anchor30Date,
          row.anchor30Close,
          row.indexAnchor30,
          row.wall10,
          row.wall30,
          row.dev10,
          row.dev30,
          row.hits10,
          row.holdDays,
          row.freeAt,
          row.freeFrom,
          JSON.stringify(row.ladder),
          JSON.stringify(row.anchors),
          JSON.stringify(row.sessions),
          scanAt,
        );
      }
      this.db
        .prepare(
          'UPDATE scans SET finished_at = ?, asof = ?, for_date = ?, universe = ?, evaluated = ?, skipped = ?, ok = 1, provisional = ? WHERE id = ?',
        )
        .run(
          finishedAt,
          result.asof,
          result.forDate,
          result.universe,
          result.evaluated,
          JSON.stringify(result.skipped),
          result.provisional ? 1 : 0,
          id,
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  public failScan(id: string, error: string, finishedAt: string): void {
    this.db
      .prepare('UPDATE scans SET finished_at = ?, ok = 0, error = ? WHERE id = ?')
      .run(finishedAt, error, id);
  }

  public latestScan(): ScanSummary | null {
    const row = this.db
      .prepare(
        'SELECT asof, for_date, provisional, finished_at, universe, evaluated, skipped FROM scans WHERE ok = 1 ORDER BY finished_at DESC LIMIT 1',
      )
      .get() as
      | {
          asof: string;
          for_date: string;
          provisional: number;
          finished_at: string;
          universe: number;
          evaluated: number;
          skipped: string;
        }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      asof: row.asof,
      forDate: row.for_date,
      provisional: row.provisional === 1,
      finishedAt: row.finished_at,
      universe: row.universe,
      evaluated: row.evaluated,
      skipped: JSON.parse(row.skipped) as Record<string, number>,
    };
  }

  /** The scan run that produced one shortlist, not merely the newest run. */
  public scanFor(forDate: string): ScanSummary | null {
    const row = this.db
      .prepare(
        'SELECT asof, for_date, provisional, finished_at, universe, evaluated, skipped FROM scans WHERE ok = 1 AND for_date = ? ORDER BY finished_at DESC LIMIT 1',
      )
      .get(forDate) as
      | {
          asof: string;
          for_date: string;
          provisional: number;
          finished_at: string;
          universe: number;
          evaluated: number;
          skipped: string;
        }
      | undefined;
    if (row === undefined) {
      return null;
    }
    return {
      asof: row.asof,
      forDate: row.for_date,
      provisional: row.provisional === 1,
      finishedAt: row.finished_at,
      universe: row.universe,
      evaluated: row.evaluated,
      skipped: JSON.parse(row.skipped) as Record<string, number>,
    };
  }

  public forDates(): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT for_date FROM candidates ORDER BY for_date')
      .all() as Array<{ for_date: string }>;
    return rows.map((row) => row.for_date);
  }

  public candidates(forDate: string): CandidateRow[] {
    const rows = this.db
      .prepare('SELECT * FROM candidates WHERE for_date = ? ORDER BY wall10 / prev_close ASC')
      .all(forDate) as unknown as CandidateDbRow[];
    return rows.map(toCandidate);
  }

  public candidate(forDate: string, code: string): CandidateRow | null {
    const row = this.db
      .prepare('SELECT * FROM candidates WHERE for_date = ? AND code = ?')
      .get(forDate, code) as unknown as CandidateDbRow | undefined;
    return row === undefined ? null : toCandidate(row);
  }

  public addWatch(code: string, name: string | null, at: string): void {
    this.db
      .prepare('INSERT INTO watchlist (code, name, added_at) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET name = excluded.name')
      .run(code, name, at);
  }

  public removeWatch(code: string): void {
    this.db.prepare('DELETE FROM watchlist WHERE code = ?').run(code);
  }

  public watchlist(): Array<{ code: string; name: string | null; addedAt: string }> {
    const rows = this.db
      .prepare('SELECT code, name, added_at FROM watchlist ORDER BY added_at')
      .all() as Array<{ code: string; name: string | null; added_at: string }>;
    return rows.map((row) => ({ code: row.code, name: row.name, addedAt: row.added_at }));
  }

  public appendEvent(kind: string, code: string | null, message: string, ts: string): void {
    this.db
      .prepare('INSERT INTO events (id, code, kind, message, ts) VALUES (?, ?, ?, ?, ?)')
      .run(randomUUID(), code, kind, message, ts);
  }

  public hasEventSince(kind: string, code: string, since: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS hit FROM events WHERE kind = ? AND code = ? AND ts >= ? LIMIT 1')
      .get(kind, code, since) as { hit: number } | undefined;
    return row !== undefined;
  }

  public events(limit = 50): StoredEvent[] {
    return this.db
      .prepare('SELECT id, code, kind, message, ts FROM events ORDER BY ts DESC LIMIT ?')
      .all(limit) as unknown as StoredEvent[];
  }

  public get(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  public set(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }
}

function toCandidate(row: CandidateDbRow): CandidateRow {
  return {
    forDate: row.for_date,
    code: row.code,
    name: row.name,
    board: row.board as CandidateRow['board'],
    prevClose: row.prev_close,
    limitUp: row.limit_up,
    anchor10Date: row.anchor10_date,
    anchor10Close: row.anchor10_close,
    indexAnchor10: row.index_anchor10,
    anchor30Date: row.anchor30_date,
    anchor30Close: row.anchor30_close,
    indexAnchor30: row.index_anchor30,
    wall10: row.wall10,
    wall30: row.wall30,
    dev10: row.dev10,
    dev30: row.dev30,
    hits10: row.hits10,
    holdDays: row.hold_days,
    freeAt: row.free_at,
    freeFrom: row.free_from,
    ladder: JSON.parse(row.ladder) as HoldRow[],
    anchors: JSON.parse(row.anchors) as CandidateRow['anchors'],
    sessions: JSON.parse(row.sessions) as string[],
  };
}
