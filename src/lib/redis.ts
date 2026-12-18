import { Redis } from 'ioredis';
import type { McpProvider } from '../db/index.js';
import type { AuthorizationCodeRecord } from '../oauth.js';
import { generateUuid } from './crypto.js';
import { truncateString } from './utils.js';

export interface RedisConfig {
  url: string;
  prefix: string;
  cacheTtlSeconds: number;
}

export interface ReloadEvent {
  scope: 'accounts' | 'databases';
  databaseId?: string;
  provider?: McpProvider;
  senderId: string;
  timestamp: string;
}

export interface RemoteDbStatus {
  databaseId: string;
  provider: McpProvider;
  enabled: boolean;
  connected: boolean;
  target: string | null;
  updatedAt: string;
}

export interface AdminSessionRecord {
  jti: string;
  sub: string;
  ip: string;
  userAgent: string;
  createdAt: string;
  expiresAt: string;
}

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

export const QUERY_LOG_TTL_SECONDS = 3600; // 1 hour
export const QUERY_LOG_MAX_ENTRIES = 1000;

export interface RedisCommandClientLike {
  status: string;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  publish(channel: string, message: string): Promise<number>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, expiryMode: 'EX', time: number): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  getdel?(key: string): Promise<string | null>;
  zadd(key: string, score: number, member: string): Promise<number | string>;
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<number>;
  zremrangebyrank(key: string, start: number, stop: number): Promise<number>;
  zrevrange(key: string, start: number, stop: number): Promise<string[]>;
  expire(key: string, seconds: number): Promise<number>;
  multi(): {
    get(key: string): unknown;
    del(key: string): unknown;
    exec(): Promise<Array<[Error | null, unknown]> | null>;
  };
  scan(
    cursor: string,
    matchOption: 'MATCH',
    pattern: string,
    countOption: 'COUNT',
    count: number,
  ): Promise<[string, string[]]>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export interface RedisSubClientLike {
  status: string;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  subscribe(...channels: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect(): void;
}

export interface RedisCoordinatorOptions {
  cmdClient?: RedisCommandClientLike;
  subClient?: RedisSubClientLike;
}

const DB_STATUS_TTL_SECONDS = 30;

function sanitizeLogEntry(entry: QueryLogEntry): QueryLogEntry {
  return {
    ...entry,
    ...(entry.userAgent !== undefined ? { userAgent: truncateString(entry.userAgent, 200) } : {}),
    ...(entry.query !== undefined ? { query: truncateString(entry.query, 2000) } : {}),
    ...(entry.error !== undefined ? { error: truncateString(entry.error, 1000) } : {}),
  };
}

export class RedisCoordinator {
  readonly instanceId = generateUuid();
  readonly prefix: string;
  readonly cacheTtlSeconds: number;

  private readonly cmdClient: RedisCommandClientLike;
  private readonly subClient: RedisSubClientLike;
  private readonly reloadChannel: string;
  private reloadListenerAttached = false;

  constructor(config: RedisConfig, options?: RedisCoordinatorOptions) {
    this.prefix = config.prefix;
    this.cacheTtlSeconds = config.cacheTtlSeconds;
    this.reloadChannel = `${config.prefix}:reload`;

    if (options?.cmdClient && options?.subClient) {
      this.cmdClient = options.cmdClient;
      this.subClient = options.subClient;
    } else {
      const baseClient = new Redis(config.url, {
        lazyConnect: false,
        maxRetriesPerRequest: 2,
      });
      this.cmdClient = baseClient as unknown as RedisCommandClientLike;
      this.subClient = baseClient.duplicate() as unknown as RedisSubClientLike;
    }

    this.cmdClient.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Redis Command Error]', msg);
    });
    this.subClient.on('error', (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Redis Subscriber Error]', msg);
    });
  }

  get connected(): boolean {
    return this.cmdClient.status === 'ready';
  }

  async publishReload(event: {
    scope: 'accounts' | 'databases';
    databaseId?: string;
    provider?: McpProvider;
  }): Promise<void> {
    const payload: ReloadEvent = {
      scope: event.scope,
      ...(event.databaseId ? { databaseId: event.databaseId } : {}),
      ...(event.provider ? { provider: event.provider } : {}),
      senderId: this.instanceId,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.cmdClient.publish(this.reloadChannel, JSON.stringify(payload));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Redis] Failed to publish reload event:', msg);
    }
  }

  async onReload(handler: (event: ReloadEvent) => Promise<void> | void): Promise<void> {
    if (!this.reloadListenerAttached) {
      this.reloadListenerAttached = true;
      this.subClient.on('message', (channel: unknown, message: unknown) => {
        if (channel !== this.reloadChannel || typeof message !== 'string') {
          return;
        }
        try {
          const parsed = JSON.parse(message) as Partial<ReloadEvent>;
          if (
            !parsed ||
            (parsed.scope !== 'accounts' && parsed.scope !== 'databases') ||
            typeof parsed.senderId !== 'string'
          ) {
            return;
          }
          if (parsed.senderId === this.instanceId) {
            return;
          }
          void Promise.resolve(handler(parsed as ReloadEvent)).catch((err: unknown) => {
            console.error('[Redis] Reload handler error:', err);
          });
        } catch (err) {
          console.error('[Redis] Failed to parse reload message:', err);
        }
      });
    }

    await this.subClient.subscribe(this.reloadChannel);
  }

  private dbStatusKey(databaseId: string): string {
    return `${this.prefix}:status:db:${databaseId}`;
  }

  async publishDbStatus(
    databaseId: string,
    status: { provider: McpProvider; enabled: boolean; connected: boolean; target: string | null },
  ): Promise<void> {
    const payload: RemoteDbStatus = {
      databaseId,
      provider: status.provider,
      enabled: status.enabled,
      connected: status.connected,
      target: status.target,
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.cmdClient.set(
        this.dbStatusKey(databaseId),
        JSON.stringify(payload),
        'EX',
        DB_STATUS_TTL_SECONDS,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Redis] Failed to publish DB status for ${databaseId}:`, msg);
    }
  }

  async clearDbStatus(databaseId: string): Promise<void> {
    try {
      await this.cmdClient.del(this.dbStatusKey(databaseId));
    } catch {
      // Ignore cleanup errors during shutdown
    }
  }

  async getDbStatus(databaseId: string): Promise<RemoteDbStatus | null> {
    try {
      const raw = await this.cmdClient.get(this.dbStatusKey(databaseId));
      if (!raw) {
        return null;
      }
      const parsed = JSON.parse(raw) as Partial<RemoteDbStatus>;
      if (
        typeof parsed.enabled !== 'boolean' ||
        typeof parsed.connected !== 'boolean' ||
        typeof parsed.updatedAt !== 'string' ||
        (parsed.provider !== 'mssql' && parsed.provider !== 'mongo' && parsed.provider !== 'pg')
      ) {
        return null;
      }
      return {
        databaseId: typeof parsed.databaseId === 'string' ? parsed.databaseId : databaseId,
        provider: parsed.provider,
        enabled: parsed.enabled,
        connected: parsed.connected,
        target: typeof parsed.target === 'string' ? parsed.target : null,
        updatedAt: parsed.updatedAt,
      };
    } catch {
      return null;
    }
  }

  private authCodeKey(code: string): string {
    return `${this.prefix}:oauth:code:${code}`;
  }

  async saveAuthCode(
    code: string,
    record: AuthorizationCodeRecord,
    ttlSeconds: number,
  ): Promise<void> {
    await this.cmdClient.set(
      this.authCodeKey(code),
      JSON.stringify(record),
      'EX',
      Math.max(1, Math.floor(ttlSeconds)),
    );
  }

  async consumeAuthCode(code: string): Promise<AuthorizationCodeRecord | null> {
    const key = this.authCodeKey(code);
    let raw: string | null = null;

    if (typeof this.cmdClient.getdel === 'function') {
      try {
        raw = await this.cmdClient.getdel(key);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/unknown command/i.test(msg)) {
          throw err;
        }
        raw = await this.consumeViaMulti(key);
      }
    } else {
      raw = await this.consumeViaMulti(key);
    }

    if (!raw) {
      return null;
    }

    try {
      return JSON.parse(raw) as AuthorizationCodeRecord;
    } catch {
      return null;
    }
  }

  private async consumeViaMulti(key: string): Promise<string | null> {
    const tx = this.cmdClient.multi();
    tx.get(key);
    tx.del(key);
    const results = await tx.exec();
    if (!results || results.length === 0) {
      return null;
    }
    const [err, val] = results[0];
    if (err) {
      throw err;
    }
    return typeof val === 'string' ? val : null;
  }

  private adminSessionKey(jti: string): string {
    return `${this.prefix}:admin:session:${jti}`;
  }

  async saveAdminSession(
    jti: string,
    record: AdminSessionRecord,
    ttlSeconds: number,
  ): Promise<void> {
    await this.cmdClient.set(
      this.adminSessionKey(jti),
      JSON.stringify(record),
      'EX',
      Math.max(1, Math.floor(ttlSeconds)),
    );
  }

  async hasAdminSession(jti: string): Promise<boolean> {
    const raw = await this.cmdClient.get(this.adminSessionKey(jti));
    return raw !== null;
  }

  async deleteAdminSession(jti: string): Promise<void> {
    await this.cmdClient.del(this.adminSessionKey(jti));
  }

  private queryLogsKey(): string {
    return `${this.prefix}:logs:queries`;
  }

  async appendQueryLog(entry: QueryLogEntry): Promise<void> {
    const key = this.queryLogsKey();
    const sanitized = sanitizeLogEntry(entry);
    const parsedTime = Date.parse(sanitized.timestamp);
    const score = Number.isNaN(parsedTime) ? Date.now() : parsedTime;
    const cutoff = score - QUERY_LOG_TTL_SECONDS * 1000;

    try {
      await this.cmdClient.zadd(key, score, JSON.stringify(sanitized));
      await this.cmdClient.zremrangebyscore(key, '-inf', cutoff);
      await this.cmdClient.zremrangebyrank(key, 0, -(QUERY_LOG_MAX_ENTRIES + 1));
      await this.cmdClient.expire(key, QUERY_LOG_TTL_SECONDS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Redis] Failed to append query log:', msg);
    }
  }

  async getQueryLogs(options?: {
    provider?: McpProvider;
    databaseId?: string;
    status?: 'ok' | 'error';
    accountId?: string;
    limit?: number;
  }): Promise<QueryLogEntry[]> {
    const key = this.queryLogsKey();
    const cutoff = Date.now() - QUERY_LOG_TTL_SECONDS * 1000;
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
    const accountFilter = options?.accountId?.trim().toLowerCase();
    const databaseFilter = options?.databaseId?.trim();

    try {
      await this.cmdClient.zremrangebyscore(key, '-inf', cutoff);
      const rawEntries = await this.cmdClient.zrevrange(key, 0, QUERY_LOG_MAX_ENTRIES - 1);
      const logs: QueryLogEntry[] = [];

      for (const raw of rawEntries) {
        try {
          const parsed = JSON.parse(raw) as QueryLogEntry;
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
          logs.push(parsed);
          if (logs.length >= limit) {
            break;
          }
        } catch {
          // Skip malformed log entries
        }
      }

      return logs;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Redis] Failed to read query logs:', msg);
      return [];
    }
  }

  async clearQueryLogs(): Promise<void> {
    await this.cmdClient.del(this.queryLogsKey());
  }

  private cacheKey(databaseId: string, key: string): string {
    return `${this.prefix}:cache:db:${databaseId}:${key}`;
  }

  async getCachedJson<T>(databaseId: string, key: string): Promise<T | null> {
    if (this.cacheTtlSeconds <= 0) {
      return null;
    }
    try {
      const raw = await this.cmdClient.get(this.cacheKey(databaseId, key));
      if (!raw) {
        return null;
      }
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setCachedJson(
    databaseId: string,
    key: string,
    value: unknown,
    ttlSeconds = this.cacheTtlSeconds,
  ): Promise<void> {
    if (ttlSeconds <= 0) {
      return;
    }
    try {
      await this.cmdClient.set(
        this.cacheKey(databaseId, key),
        JSON.stringify(value),
        'EX',
        Math.floor(ttlSeconds),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Redis] Failed to write cache for ${databaseId}:${key}:`, msg);
    }
  }

  private async deleteKeysByPattern(pattern: string, label: string): Promise<void> {
    try {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await this.cmdClient.scan(
          cursor,
          'MATCH',
          pattern,
          'COUNT',
          100,
        );
        cursor = nextCursor;
        if (keys.length > 0) {
          await this.cmdClient.del(...keys);
        }
      } while (cursor !== '0');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Redis] Failed to invalidate cache for ${label}:`, msg);
    }
  }

  async invalidateDatabaseCache(databaseId: string): Promise<void> {
    await this.deleteKeysByPattern(`${this.prefix}:cache:db:${databaseId}:*`, databaseId);
  }

  async invalidateAllDatabaseCaches(): Promise<void> {
    await this.deleteKeysByPattern(`${this.prefix}:cache:db:*`, 'all databases');
  }

  async close(): Promise<void> {
    const closeClient = async (client: { quit(): Promise<unknown>; disconnect(): void }) => {
      try {
        await client.quit();
      } catch {
        try {
          client.disconnect();
        } catch {
          // Ignore disconnect errors
        }
      }
    };

    await Promise.all([closeClient(this.subClient), closeClient(this.cmdClient)]);
  }
}

export function createRedisCoordinator(config: RedisConfig): RedisCoordinator {
  return new RedisCoordinator(config);
}

/**
 * Cache-aside helper for read-only metadata operations.
 */
export async function readThroughCache<T>(
  redis: RedisCoordinator | undefined,
  databaseId: string,
  key: string,
  fn: () => Promise<T>,
  shouldCache?: (value: T) => boolean,
): Promise<T> {
  if (redis) {
    const cached = await redis.getCachedJson<T>(databaseId, key);
    if (cached !== null) {
      return cached;
    }
  }

  const fresh = await fn();
  if (redis && (!shouldCache || shouldCache(fresh))) {
    await redis.setCachedJson(databaseId, key, fresh);
  }
  return fresh;
}
