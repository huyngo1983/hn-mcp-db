import { generateUuid } from '../lib/crypto.js';
import type { QueryLogEntry } from '../lib/auditLogs.js';
import { getMcpRequestContext } from '../mcp/context.js';

export type DbLogProvider = 'mssql' | 'mongo' | 'pg';

export interface QueryLogMeta<T> {
  provider: DbLogProvider;
  databaseId: string;
  target: string;
  operation: string;
  query?: string;
  collection?: string;
  params?: Record<string, unknown>;
  getResultCount?: (result: T) => number;
}

export type QueryLogSink = (entry: QueryLogEntry) => void | Promise<void>;

let queryLogSink: QueryLogSink | undefined;

export function setQueryLogSink(sink: QueryLogSink | undefined): void {
  queryLogSink = sink;
}

function emitToSink(entry: QueryLogEntry): void {
  if (!queryLogSink) {
    return;
  }
  void Promise.resolve(queryLogSink(entry)).catch(() => undefined);
}

/**
 * Executes a database operation and logs the executed query/parameters, caller account,
 * duration, and row/document count (or error) to stdout/stderr and optional query log sink.
 */
export async function executeWithQueryLog<T>(
  meta: QueryLogMeta<T>,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const timestamp = new Date(startedAt).toISOString();
  const ctx = getMcpRequestContext();
  const trimmedQuery = meta.query !== undefined ? meta.query.trim() : undefined;

  const baseFields: Record<string, unknown> = {
    timestamp,
    databaseId: meta.databaseId,
    target: meta.target,
    operation: meta.operation,
    ...(ctx?.accountId ? { accountId: ctx.accountId } : {}),
    ...(ctx?.accountName ? { accountName: ctx.accountName } : {}),
    ...(ctx?.userAgent ? { userAgent: ctx.userAgent } : {}),
    ...(meta.collection ? { collection: meta.collection } : {}),
    ...(trimmedQuery !== undefined ? { query: trimmedQuery } : {}),
    ...(meta.params !== undefined ? { params: meta.params } : {}),
  };

  try {
    const result = await fn();
    const durationMs = Date.now() - startedAt;
    const resultCount = meta.getResultCount ? meta.getResultCount(result) : undefined;

    console.log(`[DB Query][${meta.provider}:${meta.databaseId}] ${meta.operation}`, {
      ...baseFields,
      status: 'ok',
      durationMs,
      ...(resultCount !== undefined ? { resultCount } : {}),
    });

    emitToSink({
      id: generateUuid(),
      timestamp,
      provider: meta.provider,
      databaseId: meta.databaseId,
      target: meta.target,
      operation: meta.operation,
      status: 'ok',
      durationMs,
      ...(ctx?.accountId ? { accountId: ctx.accountId } : {}),
      ...(ctx?.accountName ? { accountName: ctx.accountName } : {}),
      ...(ctx?.ip ? { ip: ctx.ip } : {}),
      ...(ctx?.userAgent ? { userAgent: ctx.userAgent } : {}),
      ...(meta.collection ? { collection: meta.collection } : {}),
      ...(trimmedQuery !== undefined ? { query: trimmedQuery } : {}),
      ...(meta.params !== undefined ? { params: meta.params } : {}),
      ...(resultCount !== undefined ? { resultCount } : {}),
    });

    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);

    console.error(`[DB Query][${meta.provider}:${meta.databaseId}] ${meta.operation} FAILED`, {
      ...baseFields,
      status: 'error',
      durationMs,
      error: message,
    });

    emitToSink({
      id: generateUuid(),
      timestamp,
      provider: meta.provider,
      databaseId: meta.databaseId,
      target: meta.target,
      operation: meta.operation,
      status: 'error',
      durationMs,
      ...(ctx?.accountId ? { accountId: ctx.accountId } : {}),
      ...(ctx?.accountName ? { accountName: ctx.accountName } : {}),
      ...(ctx?.ip ? { ip: ctx.ip } : {}),
      ...(ctx?.userAgent ? { userAgent: ctx.userAgent } : {}),
      ...(meta.collection ? { collection: meta.collection } : {}),
      ...(trimmedQuery !== undefined ? { query: trimmedQuery } : {}),
      ...(meta.params !== undefined ? { params: meta.params } : {}),
      error: message,
    });

    throw err;
  }
}
