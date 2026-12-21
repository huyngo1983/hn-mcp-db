import fs from 'node:fs';
import path from 'node:path';
import type { McpProvider } from '../db/index.js';
import { truncateString, writeJsonFileAtomically } from './utils.js';

export interface QueryLogEntry {
  id: string;
  timestamp: string;
  provider: McpProvider;
  databaseId?: string;
  target: string;
  operation: string;
  status: 'ok' | 'error';
  durationMs: number;
  accountId?: string;
  accountName?: string;
  ip?: string;
  userAgent?: string;
  collection?: string;
  query?: string;
  params?: Record<string, unknown>;
  resultCount?: number;
  error?: string;
}

export const AUDIT_LOG_MAX_ENTRIES_PER_DAY = 10_000;

const LOG_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const LOG_FILE_REGEX = /^logs-(\d{4}-\d{2}-\d{2})\.json$/;
const LOCK_STALE_MS = 5_000;
const LOCK_RETRY_COUNT = 20;
const LOCK_RETRY_DELAY_MS = 5;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface AuditLogQueryOptions {
  date?: string;
  provider?: McpProvider;
  databaseId?: string;
  status?: 'ok' | 'error';
  accountId?: string;
  limit?: number;
}

export function isValidLogDate(value: string): boolean {
  const match = LOG_DATE_REGEX.exec(value);
  if (!match) {
    return false;
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export function getLogDateFromTimestamp(timestamp?: string): string {
  if (timestamp) {
    const parsedMs = Date.parse(timestamp);
    if (!Number.isNaN(parsedMs)) {
      return new Date(parsedMs).toISOString().slice(0, 10);
    }
  }
  return new Date().toISOString().slice(0, 10);
}

export function getLogFileNameForDate(date: string): string {
  if (!isValidLogDate(date)) {
    throw new Error(`Invalid log date "${date}". Expected YYYY-MM-DD.`);
  }
  return `logs-${date}.json`;
}

function sanitizeAuditEntry(entry: QueryLogEntry): QueryLogEntry {
  return {
    ...entry,
    ...(entry.userAgent !== undefined ? { userAgent: truncateString(entry.userAgent, 200) } : {}),
    ...(entry.query !== undefined ? { query: truncateString(entry.query, 2000) } : {}),
    ...(entry.error !== undefined ? { error: truncateString(entry.error, 1000) } : {}),
  };
}

function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  const str = typeof value === 'string' ? value : JSON.stringify(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

/**
 * Serializes QueryLogEntry rows into RFC-4180 CSV format.
 */
export function formatAuditLogsAsCsv(entries: readonly QueryLogEntry[]): string {
  const headers = [
    'id',
    'timestamp',
    'provider',
    'databaseId',
    'operation',
    'status',
    'durationMs',
    'resultCount',
    'accountId',
    'accountName',
    'ip',
    'userAgent',
    'target',
    'collection',
    'query',
    'error',
  ];

  const lines = [headers.join(',')];
  for (const e of entries) {
    lines.push(
      [
        e.id,
        e.timestamp,
        e.provider,
        e.databaseId ?? '',
        e.operation,
        e.status,
        e.durationMs,
        e.resultCount ?? '',
        e.accountId ?? '',
        e.accountName ?? '',
        e.ip ?? '',
        e.userAgent ?? '',
        e.target,
        e.collection ?? '',
        e.query ?? '',
        e.error ?? '',
      ]
        .map(escapeCsvCell)
        .join(','),
    );
  }
  return `${lines.join('\r\n')}\r\n`;
}

/**
 * Persistent daily JSON query log store backed by data/logs/logs-YYYY-MM-DD.json.
 * Reads directly from disk (no in-memory or Redis cache) and uses per-file locking
 * with atomic writes so multiple containers sharing ./data stay consistent.
 */
export class AuditLogStore {
  private readonly logsDir: string;
  private readonly maxEntriesPerDay: number;
  private warnedWriteError = false;

  constructor(logsDir: string, maxEntriesPerDay = AUDIT_LOG_MAX_ENTRIES_PER_DAY) {
    this.logsDir = logsDir;
    this.maxEntriesPerDay = maxEntriesPerDay;
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  getFilePathForDate(date: string): string {
    return path.join(this.logsDir, getLogFileNameForDate(date));
  }

  listDates(): string[] {
    if (!fs.existsSync(this.logsDir)) {
      return [];
    }
    try {
      const files = fs.readdirSync(this.logsDir);
      const dates: string[] = [];
      for (const file of files) {
        const match = LOG_FILE_REGEX.exec(file);
        if (match && isValidLogDate(match[1])) {
          dates.push(match[1]);
        }
      }
      dates.sort((a, b) => b.localeCompare(a));
      return dates;
    } catch {
      return [];
    }
  }

  private readDayFile(date: string): QueryLogEntry[] {
    const filePath = this.getFilePathForDate(date);
    if (!fs.existsSync(filePath)) {
      return [];
    }

    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { logs?: unknown }).logs)
          ? (parsed as { logs: unknown[] }).logs
          : [];
      return items.filter(
        (item): item is QueryLogEntry =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { id?: unknown }).id === 'string',
      );
    } catch {
      return [];
    }
  }

  private withDayLock<T>(filePath: string, fn: () => T): T {
    const lockPath = `${filePath}.lock`;
    let fd: number | undefined;

    for (let attempt = 0; attempt < LOCK_RETRY_COUNT; attempt += 1) {
      try {
        fd = fs.openSync(lockPath, 'wx');
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          throw err;
        }
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        Atomics.wait(SLEEP_BUFFER, 0, 0, LOCK_RETRY_DELAY_MS);
      }
    }

    if (fd === undefined) {
      throw new Error(`Timed out acquiring lock for "${filePath}".`);
    }

    try {
      return fn();
    } finally {
      try {
        fs.closeSync(fd);
      } finally {
        fs.rmSync(lockPath, { force: true });
      }
    }
  }

  append(entry: QueryLogEntry): void {
    const sanitized = sanitizeAuditEntry(entry);
    const dateKey = getLogDateFromTimestamp(sanitized.timestamp);
    const filePath = this.getFilePathForDate(dateKey);

    try {
      fs.mkdirSync(this.logsDir, { recursive: true });
      this.withDayLock(filePath, () => {
        const entries = this.readDayFile(dateKey);
        entries.push(sanitized);
        const trimmed =
          entries.length > this.maxEntriesPerDay
            ? entries.slice(entries.length - this.maxEntriesPerDay)
            : entries;
        writeJsonFileAtomically(filePath, trimmed);
      });
    } catch (err) {
      if (!this.warnedWriteError) {
        this.warnedWriteError = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[AuditLog] Could not append to "${filePath}" (${msg}).`);
      }
    }
  }

  query(options?: AuditLogQueryOptions): QueryLogEntry[] {
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 5000));
    const accountFilter = options?.accountId?.trim().toLowerCase();
    const databaseFilter = options?.databaseId?.trim();

    let dates: string[];
    if (options?.date !== undefined) {
      if (!isValidLogDate(options.date)) {
        return [];
      }
      dates = [options.date];
    } else {
      dates = this.listDates();
    }

    const results: QueryLogEntry[] = [];

    for (const date of dates) {
      const entries = this.readDayFile(date);
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (!entry || typeof entry.id !== 'string') {
          continue;
        }
        if (options?.provider && entry.provider !== options.provider) {
          continue;
        }
        if (databaseFilter && entry.databaseId !== databaseFilter) {
          continue;
        }
        if (options?.status && entry.status !== options.status) {
          continue;
        }
        if (
          accountFilter &&
          !(entry.accountId ?? '').toLowerCase().includes(accountFilter) &&
          !(entry.accountName ?? '').toLowerCase().includes(accountFilter)
        ) {
          continue;
        }
        results.push(entry);
        if (results.length >= limit) {
          return results;
        }
      }
    }

    return results;
  }

  clear(date?: string): void {
    const targetDates = date !== undefined ? (isValidLogDate(date) ? [date] : []) : this.listDates();
    for (const targetDate of targetDates) {
      const filePath = this.getFilePathForDate(targetDate);
      try {
        if (!fs.existsSync(filePath)) {
          continue;
        }
        this.withDayLock(filePath, () => {
          fs.rmSync(filePath, { force: true });
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[AuditLog] Could not clear "${filePath}" (${msg}).`);
      }
    }
  }
}

export function getDefaultAuditLogDir(): string {
  return path.resolve(process.cwd(), 'data', 'logs');
}

export function createAuditLogStore(logsDir = getDefaultAuditLogDir()): AuditLogStore {
  return new AuditLogStore(logsDir);
}
