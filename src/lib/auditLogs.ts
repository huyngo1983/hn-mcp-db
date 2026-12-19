import fs from 'node:fs';
import path from 'node:path';
import type { McpProvider } from '../db/index.js';
import type { QueryLogEntry } from './redis.js';
import { truncateString } from './utils.js';

export const AUDIT_LOG_MAX_ENTRIES = 10_000;
const AUDIT_LOG_TRIM_THRESHOLD = 11_000;

export interface AuditLogQueryOptions {
  provider?: McpProvider;
  databaseId?: string;
  status?: 'ok' | 'error';
  accountId?: string;
  limit?: number;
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
 * Persistent append-only JSONL audit log store backed by data/audit-logs.jsonl.
 * Safe for concurrent appends across containers sharing ./data and degrades gracefully on read-only mounts.
 */
export class AuditLogStore {
  private readonly filePath: string;
  private readonly maxEntries: number;
  private appendCountSinceCheck = 0;
  private warnedWriteError = false;

  constructor(filePath: string, maxEntries = AUDIT_LOG_MAX_ENTRIES) {
    this.filePath = filePath;
    this.maxEntries = maxEntries;
  }

  getFilePath(): string {
    return this.filePath;
  }

  append(entry: QueryLogEntry): void {
    const sanitized = sanitizeAuditEntry(entry);
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.appendFileSync(this.filePath, `${JSON.stringify(sanitized)}\n`, 'utf8');
      this.appendCountSinceCheck += 1;
      if (this.appendCountSinceCheck >= 250) {
        this.appendCountSinceCheck = 0;
        this.trimIfNeeded();
      }
    } catch (err) {
      if (!this.warnedWriteError) {
        this.warnedWriteError = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[AuditLog] Could not append to "${this.filePath}" (${msg}).`);
      }
    }
  }

  private trimIfNeeded(): void {
    try {
      if (!fs.existsSync(this.filePath)) {
        return;
      }
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (lines.length <= Math.max(this.maxEntries, AUDIT_LOG_TRIM_THRESHOLD)) {
        return;
      }
      const kept = lines.slice(lines.length - this.maxEntries);
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, `${kept.join('\n')}\n`, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch {
      // Ignore trim errors on read-only or contended mounts
    }
  }

  query(options?: AuditLogQueryOptions): QueryLogEntry[] {
    if (!fs.existsSync(this.filePath)) {
      return [];
    }

    const limit = Math.max(1, Math.min(options?.limit ?? 100, 5000));
    const accountFilter = options?.accountId?.trim().toLowerCase();
    const databaseFilter = options?.databaseId?.trim();

    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, 'utf8');
    } catch {
      return [];
    }

    const lines = raw.split(/\r?\n/);
    const results: QueryLogEntry[] = [];

    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim();
      if (!line) {
        continue;
      }
      try {
        const parsed = JSON.parse(line) as QueryLogEntry;
        if (!parsed || typeof parsed.id !== 'string') {
          continue;
        }
        if (options?.provider && parsed.provider !== options.provider) {
          continue;
        }
        if (databaseFilter && parsed.databaseId !== databaseFilter) {
          continue;
        }
        if (options?.status && parsed.status !== options.status) {
          continue;
        }
        if (
          accountFilter &&
          !(parsed.accountId ?? '').toLowerCase().includes(accountFilter) &&
          !(parsed.accountName ?? '').toLowerCase().includes(accountFilter)
        ) {
          continue;
        }
        results.push(parsed);
        if (results.length >= limit) {
          break;
        }
      } catch {
        // Skip malformed lines
      }
    }

    return results;
  }

  clear(): void {
    try {
      if (fs.existsSync(this.filePath)) {
        fs.writeFileSync(this.filePath, '', 'utf8');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[AuditLog] Could not clear "${this.filePath}" (${msg}).`);
    }
  }
}

export function getDefaultAuditLogFilePath(): string {
  return path.resolve(process.cwd(), 'data', 'audit-logs.jsonl');
}

export function createAuditLogStore(filePath = getDefaultAuditLogFilePath()): AuditLogStore {
  return new AuditLogStore(filePath);
}
