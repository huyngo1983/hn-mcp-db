import { getMcpRequestContext } from '../mcp/context.js';

export type DbLogProvider = 'mssql' | 'mongo' | 'pg';

export interface QueryLogMeta<T> {
  provider: DbLogProvider;
  target: string;
  operation: string;
  query?: string;
  collection?: string;
  params?: Record<string, unknown>;
  getResultCount?: (result: T) => number;
}

/**
 * Executes a database operation and logs the executed query/parameters, caller account,
 * duration, and row/document count (or error) to stdout/stderr.
 */
export async function executeWithQueryLog<T>(
  meta: QueryLogMeta<T>,
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const ctx = getMcpRequestContext();

  const baseFields: Record<string, unknown> = {
    timestamp: new Date().toISOString(),
    target: meta.target,
    operation: meta.operation,
    ...(ctx?.accountId ? { accountId: ctx.accountId } : {}),
    ...(ctx?.accountName ? { accountName: ctx.accountName } : {}),
    ...(meta.collection ? { collection: meta.collection } : {}),
    ...(meta.query !== undefined ? { query: meta.query.trim() } : {}),
    ...(meta.params !== undefined ? { params: meta.params } : {}),
  };

  try {
    const result = await fn();
    const durationMs = Date.now() - startedAt;
    console.log(`[DB Query][${meta.provider}] ${meta.operation}`, {
      ...baseFields,
      status: 'ok',
      durationMs,
      ...(meta.getResultCount ? { resultCount: meta.getResultCount(result) } : {}),
    });
    return result;
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[DB Query][${meta.provider}] ${meta.operation} FAILED`, {
      ...baseFields,
      status: 'error',
      durationMs,
      error: message,
    });
    throw err;
  }
}
