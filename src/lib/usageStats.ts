import fs from 'node:fs';
import path from 'node:path';
import type { McpProvider } from '../db/index.js';
import type { QueryLogEntry } from './auditLogs.js';
import { writeJsonFileAtomically } from './utils.js';

const MAX_DAILY_BUCKETS = 90;
const FLUSH_DEBOUNCE_MS = 2_000;

export interface ToolStatBucket {
  calls: number;
  ok: number;
  errors: number;
  totalDurationMs: number;
  lastUsedAt: string;
}

export interface DatabaseStatBucket {
  provider: McpProvider;
  calls: number;
  ok: number;
  errors: number;
  totalDurationMs: number;
  lastUsedAt: string;
}

export interface AccountStatBucket {
  accountName: string;
  calls: number;
  ok: number;
  errors: number;
  lastUsedAt: string;
}

export interface DailyStatBucket {
  calls: number;
  ok: number;
  errors: number;
}

export interface UsageStatsData {
  version: 1;
  updatedAt: string;
  totals: {
    calls: number;
    ok: number;
    errors: number;
    totalDurationMs: number;
  };
  byTool: Record<string, ToolStatBucket>;
  byDatabase: Record<string, DatabaseStatBucket>;
  byAccount: Record<string, AccountStatBucket>;
  byDay: Record<string, DailyStatBucket>;
}

export interface UsageEventInput {
  tool: string;
  provider?: McpProvider;
  databaseId?: string;
  accountId?: string;
  accountName?: string;
  status: 'ok' | 'error';
  durationMs: number;
  timestamp?: string;
}

function createEmptyStats(nowIso = new Date().toISOString()): UsageStatsData {
  return {
    version: 1,
    updatedAt: nowIso,
    totals: {
      calls: 0,
      ok: 0,
      errors: 0,
      totalDurationMs: 0,
    },
    byTool: {},
    byDatabase: {},
    byAccount: {},
    byDay: {},
  };
}

function maxIso(a: string, b: string): string {
  return a >= b ? a : b;
}

function normalizeStatsData(raw: unknown): UsageStatsData {
  const empty = createEmptyStats();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return empty;
  }
  const obj = raw as Partial<UsageStatsData>;
  const totals = obj.totals;
  return {
    version: 1,
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : empty.updatedAt,
    totals: {
      calls: typeof totals?.calls === 'number' ? totals.calls : 0,
      ok: typeof totals?.ok === 'number' ? totals.ok : 0,
      errors: typeof totals?.errors === 'number' ? totals.errors : 0,
      totalDurationMs: typeof totals?.totalDurationMs === 'number' ? totals.totalDurationMs : 0,
    },
    byTool: obj.byTool && typeof obj.byTool === 'object' ? { ...obj.byTool } : {},
    byDatabase: obj.byDatabase && typeof obj.byDatabase === 'object' ? { ...obj.byDatabase } : {},
    byAccount: obj.byAccount && typeof obj.byAccount === 'object' ? { ...obj.byAccount } : {},
    byDay: obj.byDay && typeof obj.byDay === 'object' ? { ...obj.byDay } : {},
  };
}

function applyEvent(target: UsageStatsData, event: UsageEventInput): void {
  const ts = event.timestamp || new Date().toISOString();
  const isOk = event.status === 'ok';
  const duration = Number.isFinite(event.durationMs) && event.durationMs >= 0 ? event.durationMs : 0;

  target.updatedAt = maxIso(target.updatedAt, ts);
  target.totals.calls += 1;
  if (isOk) {
    target.totals.ok += 1;
  } else {
    target.totals.errors += 1;
  }
  target.totals.totalDurationMs += duration;

  const toolKey = event.tool || 'unknown';
  const prevTool = target.byTool[toolKey];
  if (prevTool) {
    prevTool.calls += 1;
    if (isOk) prevTool.ok += 1;
    else prevTool.errors += 1;
    prevTool.totalDurationMs += duration;
    prevTool.lastUsedAt = maxIso(prevTool.lastUsedAt, ts);
  } else {
    target.byTool[toolKey] = {
      calls: 1,
      ok: isOk ? 1 : 0,
      errors: isOk ? 0 : 1,
      totalDurationMs: duration,
      lastUsedAt: ts,
    };
  }

  if (event.databaseId && event.provider) {
    const prevDb = target.byDatabase[event.databaseId];
    if (prevDb) {
      prevDb.provider = event.provider;
      prevDb.calls += 1;
      if (isOk) prevDb.ok += 1;
      else prevDb.errors += 1;
      prevDb.totalDurationMs += duration;
      prevDb.lastUsedAt = maxIso(prevDb.lastUsedAt, ts);
    } else {
      target.byDatabase[event.databaseId] = {
        provider: event.provider,
        calls: 1,
        ok: isOk ? 1 : 0,
        errors: isOk ? 0 : 1,
        totalDurationMs: duration,
        lastUsedAt: ts,
      };
    }
  }

  const accKey = event.accountId || 'unknown';
  const prevAcc = target.byAccount[accKey];
  if (prevAcc) {
    if (event.accountName) prevAcc.accountName = event.accountName;
    prevAcc.calls += 1;
    if (isOk) prevAcc.ok += 1;
    else prevAcc.errors += 1;
    prevAcc.lastUsedAt = maxIso(prevAcc.lastUsedAt, ts);
  } else {
    target.byAccount[accKey] = {
      accountName: event.accountName || accKey,
      calls: 1,
      ok: isOk ? 1 : 0,
      errors: isOk ? 0 : 1,
      lastUsedAt: ts,
    };
  }

  const dayKey = ts.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) {
    const prevDay = target.byDay[dayKey];
    if (prevDay) {
      prevDay.calls += 1;
      if (isOk) prevDay.ok += 1;
      else prevDay.errors += 1;
    } else {
      target.byDay[dayKey] = {
        calls: 1,
        ok: isOk ? 1 : 0,
        errors: isOk ? 0 : 1,
      };
    }

    const dayKeys = Object.keys(target.byDay).sort();
    if (dayKeys.length > MAX_DAILY_BUCKETS) {
      const toRemove = dayKeys.slice(0, dayKeys.length - MAX_DAILY_BUCKETS);
      for (const oldKey of toRemove) {
        delete target.byDay[oldKey];
      }
    }
  }
}

/**
 * JSON-file-backed MCP tool & query usage statistics store (data/usage-stats.json).
 * Uses debounced atomic delta-merge writes so multiple containers sharing ./data do not clobber each other.
 */
export class UsageStatsStore {
  private readonly filePath: string;
  private pendingEvents: UsageEventInput[] = [];
  private flushTimer?: NodeJS.Timeout;
  private warnedWriteError = false;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  getFilePath(): string {
    return this.filePath;
  }

  private readFromDisk(): UsageStatsData {
    if (!fs.existsSync(this.filePath)) {
      return createEmptyStats();
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      return normalizeStatsData(JSON.parse(raw));
    } catch {
      return createEmptyStats();
    }
  }

  record(event: UsageEventInput): void {
    this.pendingEvents.push(event);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = undefined;
        this.flush();
      }, FLUSH_DEBOUNCE_MS);
      this.flushTimer.unref();
    }
  }

  recordQueryLog(entry: QueryLogEntry): void {
    this.record({
      tool: `${entry.provider}.${entry.operation}`,
      provider: entry.provider,
      databaseId: entry.databaseId,
      accountId: entry.accountId,
      accountName: entry.accountName,
      status: entry.status,
      durationMs: entry.durationMs,
      timestamp: entry.timestamp,
    });
  }

  flush(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    if (this.pendingEvents.length === 0) {
      return;
    }

    const batch = this.pendingEvents;
    this.pendingEvents = [];

    try {
      const current = this.readFromDisk();
      for (const ev of batch) {
        applyEvent(current, ev);
      }
      writeJsonFileAtomically(this.filePath, current);
    } catch (err) {
      if (!this.warnedWriteError) {
        this.warnedWriteError = true;
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[UsageStats] Could not persist "${this.filePath}" (${msg}).`);
      }
    }
  }

  getStats(): UsageStatsData {
    if (this.pendingEvents.length > 0) {
      this.flush();
    }
    return this.readFromDisk();
  }

  reset(): UsageStatsData {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    this.pendingEvents = [];
    const empty = createEmptyStats();
    try {
      writeJsonFileAtomically(this.filePath, empty);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[UsageStats] Could not reset "${this.filePath}" (${msg}).`);
    }
    return empty;
  }
}

export function getDefaultUsageStatsFilePath(): string {
  return path.resolve(process.cwd(), 'data', 'usage-stats.json');
}

export function createUsageStatsStore(filePath = getDefaultUsageStatsFilePath()): UsageStatsStore {
  return new UsageStatsStore(filePath);
}
