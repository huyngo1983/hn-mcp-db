import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { MongoDbClient } from './mongo.js';
import { PostgresClient, type PgConfig } from './pg.js';
import { SqlServerClient } from './sql.js';

export type McpProvider = 'mssql' | 'mongo' | 'pg';

export type DbConfig =
  | {
      mode: 'connectionString';
      connectionString: string;
    }
  | {
      mode: 'params';
      host: string;
      port: number;
      user: string;
      password: string;
      database: string;
      encrypt: boolean;
      trustServerCertificate: boolean;
    };

export interface MongoConfig {
  uri: string;
  database?: string;
  allowedCollections: Set<string>;
}

export class DatabaseValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseValidationError';
  }
}

const stringListSchema = z
  .array(z.string().trim())
  .optional()
  .default([])
  .transform((items) => items.filter((item) => item.length > 0));

export const MssqlSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(['connectionString', 'params']).default('connectionString'),
    connectionString: z.string().trim().optional().default(''),
    host: z.string().trim().optional().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(1433),
    user: z.string().trim().optional().default(''),
    password: z.string().optional().default(''),
    database: z.string().trim().optional().default(''),
    encrypt: z.boolean().default(false),
    trustServerCertificate: z.boolean().default(true),
    allowedTables: stringListSchema,
  })
  .superRefine((val, ctx) => {
    if (!val.enabled) {
      return;
    }
    if (val.mode === 'connectionString') {
      if (!val.connectionString) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connectionString'],
          message: 'connectionString is required when MSSQL is enabled in connectionString mode',
        });
      }
      return;
    }
    if (!val.host) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['host'],
        message: 'host is required when MSSQL is enabled in params mode',
      });
    }
    if (!val.user) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['user'],
        message: 'user is required when MSSQL is enabled in params mode',
      });
    }
    if (!val.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: 'password is required when MSSQL is enabled in params mode',
      });
    }
    if (!val.database) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['database'],
        message: 'database is required when MSSQL is enabled in params mode',
      });
    }
  });

export const MongoSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(['uri', 'params']).default('uri'),
    uri: z.string().trim().optional().default(''),
    host: z.string().trim().optional().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(27017),
    user: z.string().trim().optional().default(''),
    password: z.string().optional().default(''),
    database: z.string().trim().optional().default(''),
    authSource: z.string().trim().optional().default('admin'),
    allowedCollections: stringListSchema,
  })
  .superRefine((val, ctx) => {
    if (!val.enabled) {
      return;
    }
    if (val.mode === 'uri') {
      if (!val.uri || !/^mongodb(\+srv)?:\/\//i.test(val.uri)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['uri'],
          message: 'uri must start with "mongodb://" or "mongodb+srv://" when MongoDB is enabled in uri mode',
        });
      }
      return;
    }
    if (!val.host) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['host'],
        message: 'host is required when MongoDB is enabled in params mode',
      });
    }
    if (!val.database) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['database'],
        message: 'database is required when MongoDB is enabled in params mode',
      });
    }
  });

export const PgSettingsSchema = z
  .object({
    enabled: z.boolean().default(false),
    mode: z.enum(['connectionString', 'params']).default('connectionString'),
    connectionString: z.string().trim().optional().default(''),
    host: z.string().trim().optional().default('127.0.0.1'),
    port: z.number().int().min(1).max(65535).default(5432),
    user: z.string().trim().optional().default(''),
    password: z.string().optional().default(''),
    database: z.string().trim().optional().default(''),
    ssl: z.boolean().default(false),
    rejectUnauthorized: z.boolean().default(false),
    allowedTables: stringListSchema,
  })
  .superRefine((val, ctx) => {
    if (!val.enabled) {
      return;
    }
    if (val.mode === 'connectionString') {
      if (!val.connectionString || !/^postgres(ql)?:\/\//i.test(val.connectionString)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['connectionString'],
          message:
            'connectionString must start with "postgres://" or "postgresql://" when PostgreSQL is enabled in connectionString mode',
        });
      }
      return;
    }
    if (!val.host) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['host'],
        message: 'host is required when PostgreSQL is enabled in params mode',
      });
    }
    if (!val.user) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['user'],
        message: 'user is required when PostgreSQL is enabled in params mode',
      });
    }
    if (!val.password) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: 'password is required when PostgreSQL is enabled in params mode',
      });
    }
    if (!val.database) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['database'],
        message: 'database is required when PostgreSQL is enabled in params mode',
      });
    }
  });

export const DatabasesDataSchema = z.object({
  mssql: MssqlSettingsSchema,
  mongo: MongoSettingsSchema,
  pg: z.preprocess((v) => v ?? {}, PgSettingsSchema),
});

export type MssqlSettings = z.infer<typeof MssqlSettingsSchema>;
export type MongoSettings = z.infer<typeof MongoSettingsSchema>;
export type PgSettings = z.infer<typeof PgSettingsSchema>;
export type DatabasesData = z.infer<typeof DatabasesDataSchema>;

export interface MssqlSettingsPatch {
  enabled?: boolean;
  mode?: 'connectionString' | 'params';
  connectionString?: string;
  clearConnectionString?: boolean;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  clearPassword?: boolean;
  database?: string;
  encrypt?: boolean;
  trustServerCertificate?: boolean;
  allowedTables?: string[];
}

export interface MongoSettingsPatch {
  enabled?: boolean;
  mode?: 'uri' | 'params';
  uri?: string;
  clearUri?: boolean;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  clearPassword?: boolean;
  database?: string;
  authSource?: string;
  allowedCollections?: string[];
}

export interface PgSettingsPatch {
  enabled?: boolean;
  mode?: 'connectionString' | 'params';
  connectionString?: string;
  clearConnectionString?: boolean;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  clearPassword?: boolean;
  database?: string;
  ssl?: boolean;
  rejectUnauthorized?: boolean;
  allowedTables?: string[];
}

export interface MaskedMssqlConfig {
  enabled: boolean;
  mode: 'connectionString' | 'params';
  hasConnectionString: boolean;
  connectionStringMasked: string | null;
  host: string;
  port: number;
  user: string;
  hasPassword: boolean;
  database: string;
  encrypt: boolean;
  trustServerCertificate: boolean;
  allowedTables: string[];
  status: {
    connected: boolean;
    target: string | null;
  };
}

export interface MaskedMongoConfig {
  enabled: boolean;
  mode: 'uri' | 'params';
  hasUri: boolean;
  uriMasked: string | null;
  host: string;
  port: number;
  user: string;
  hasPassword: boolean;
  database: string;
  authSource: string;
  allowedCollections: string[];
  status: {
    connected: boolean;
    target: string | null;
  };
}

export interface MaskedPgConfig {
  enabled: boolean;
  mode: 'connectionString' | 'params';
  hasConnectionString: boolean;
  connectionStringMasked: string | null;
  host: string;
  port: number;
  user: string;
  hasPassword: boolean;
  database: string;
  ssl: boolean;
  rejectUnauthorized: boolean;
  allowedTables: string[];
  status: {
    connected: boolean;
    target: string | null;
  };
}

export interface MaskedDatabasesConfig {
  mssql: MaskedMssqlConfig;
  mongo: MaskedMongoConfig;
  pg: MaskedPgConfig;
}

export interface DatabaseHealthStatus {
  allowedProviders: McpProvider[] | null;
  providers: McpProvider[];
  sql: {
    enabled: boolean;
    connected: boolean;
  };
  mongo: {
    enabled: boolean;
    connected: boolean;
  };
  pg: {
    enabled: boolean;
    connected: boolean;
  };
}

export interface ConnectionTestResult {
  ok: boolean;
  target?: string;
  error?: string;
}

function formatZodIssues(issues: z.ZodIssue[]): string {
  return issues
    .map((issue) => {
      const pathStr = issue.path.length > 0 ? issue.path.join('.') : 'root';
      return `${pathStr}: ${issue.message}`;
    })
    .join('; ');
}

function validateDatabasesData(raw: unknown): DatabasesData {
  const parsed = DatabasesDataSchema.safeParse(raw);
  if (!parsed.success) {
    throw new DatabaseValidationError(
      `Invalid databases configuration: ${formatZodIssues(parsed.error.issues)}`,
    );
  }
  return parsed.data;
}

export function maskSqlConnectionString(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  if (/^mssql:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.password) {
        parsed.password = '***';
      }
      return parsed.toString();
    } catch {
      return '***';
    }
  }

  return trimmed.replace(/((?:^|;)\s*(?:Password|Pwd)\s*=)[^;]*/gi, '$1***');
}

export function maskMongoUri(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return trimmed.replace(/(mongodb(?:\+srv)?:\/\/[^:@/]+:)[^@/]+@/i, '$1***@');
  }
}

export function maskPgConnectionString(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return trimmed.replace(/(postgres(?:ql)?:\/\/[^:@/]+:)[^@/]+@/i, '$1***@');
  }
}

function buildSqlClient(settings: MssqlSettings): SqlServerClient | undefined {
  if (!settings.enabled) {
    return undefined;
  }

  const dbConfig: DbConfig =
    settings.mode === 'connectionString'
      ? {
          mode: 'connectionString',
          connectionString: settings.connectionString,
        }
      : {
          mode: 'params',
          host: settings.host,
          port: settings.port,
          user: settings.user,
          password: settings.password,
          database: settings.database,
          encrypt: settings.encrypt,
          trustServerCertificate: settings.trustServerCertificate,
        };

  const allowedTables = new Set(settings.allowedTables.map((item) => item.toLowerCase()));

  try {
    return new SqlServerClient(dbConfig, allowedTables);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseValidationError(msg);
  }
}

function buildMongoClient(settings: MongoSettings): MongoDbClient | undefined {
  if (!settings.enabled) {
    return undefined;
  }

  let uri = settings.uri;
  if (settings.mode === 'params') {
    const authSegment = settings.user
      ? `${encodeURIComponent(settings.user)}:${encodeURIComponent(settings.password)}@`
      : '';
    const authSource = settings.authSource || 'admin';
    const querySegment = settings.user ? `?authSource=${encodeURIComponent(authSource)}` : '';
    uri = `mongodb://${authSegment}${settings.host}:${settings.port}/${encodeURIComponent(settings.database)}${querySegment}`;
  }

  const allowedCollections = new Set(settings.allowedCollections.map((item) => item.toLowerCase()));

  try {
    return new MongoDbClient({
      uri,
      database: settings.database || undefined,
      allowedCollections,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseValidationError(msg);
  }
}

function buildPgClient(settings: PgSettings): PostgresClient | undefined {
  if (!settings.enabled) {
    return undefined;
  }

  const allowedTables = new Set(settings.allowedTables.map((item) => item.toLowerCase()));
  const pgConfig: PgConfig =
    settings.mode === 'connectionString'
      ? {
          mode: 'connectionString',
          connectionString: settings.connectionString,
          ssl: settings.ssl,
          rejectUnauthorized: settings.rejectUnauthorized,
          allowedTables,
        }
      : {
          mode: 'params',
          host: settings.host,
          port: settings.port,
          user: settings.user,
          password: settings.password,
          database: settings.database,
          ssl: settings.ssl,
          rejectUnauthorized: settings.rejectUnauthorized,
          allowedTables,
        };

  try {
    return new PostgresClient(pgConfig);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseValidationError(msg);
  }
}

/**
 * Manages SQL Server, MongoDB, and PostgreSQL configurations and live connection pools backed by data/databases.json.
 */
export class DatabaseManager {
  private readonly filePath: string;
  private readonly allowedProviders: Set<McpProvider> | null;
  private data: DatabasesData;
  private sqlClient?: SqlServerClient;
  private mongoClient?: MongoDbClient;
  private pgClient?: PostgresClient;
  private writeChain: Promise<void> = Promise.resolve();
  private onChangeHandler?: (provider: McpProvider) => void | Promise<void>;

  constructor(
    filePath: string,
    initialData: DatabasesData,
    allowedProviders: Set<McpProvider> | null = null,
  ) {
    this.filePath = filePath;
    this.allowedProviders = allowedProviders;
    this.data = initialData;
    this.sqlClient = this.isProviderAllowedByEnv('mssql')
      ? buildSqlClient(initialData.mssql)
      : undefined;
    this.mongoClient = this.isProviderAllowedByEnv('mongo')
      ? buildMongoClient(initialData.mongo)
      : undefined;
    this.pgClient = this.isProviderAllowedByEnv('pg')
      ? buildPgClient(initialData.pg)
      : undefined;
  }

  isProviderAllowedByEnv(provider: McpProvider): boolean {
    return this.allowedProviders === null || this.allowedProviders.has(provider);
  }

  setOnChange(handler: (provider: McpProvider) => void | Promise<void>): void {
    this.onChangeHandler = handler;
  }

  private notifyChange(provider: McpProvider): void {
    if (!this.onChangeHandler) {
      return;
    }
    void Promise.resolve(this.onChangeHandler(provider)).catch((err: unknown) => {
      console.error(`[DB] onChange hook error for ${provider}:`, err);
    });
  }

  getFilePath(): string {
    return this.filePath;
  }

  getClients(): {
    sqlClient?: SqlServerClient;
    mongoClient?: MongoDbClient;
    pgClient?: PostgresClient;
  } {
    return {
      sqlClient: this.sqlClient,
      mongoClient: this.mongoClient,
      pgClient: this.pgClient,
    };
  }

  getEnabledProviders(): McpProvider[] {
    const providers: McpProvider[] = [];
    if (this.sqlClient) {
      providers.push('mssql');
    }
    if (this.mongoClient) {
      providers.push('mongo');
    }
    if (this.pgClient) {
      providers.push('pg');
    }
    return providers;
  }

  getHealthStatus(): DatabaseHealthStatus {
    return {
      allowedProviders:
        this.allowedProviders === null ? null : Array.from(this.allowedProviders),
      providers: this.getEnabledProviders(),
      sql: {
        enabled: Boolean(this.sqlClient),
        connected: this.sqlClient?.connected ?? false,
      },
      mongo: {
        enabled: Boolean(this.mongoClient),
        connected: this.mongoClient?.connected ?? false,
      },
      pg: {
        enabled: Boolean(this.pgClient),
        connected: this.pgClient?.connected ?? false,
      },
    };
  }

  getMaskedConfig(): MaskedDatabasesConfig {
    const { mssql, mongo, pg } = this.data;
    return {
      mssql: {
        enabled: mssql.enabled,
        mode: mssql.mode,
        hasConnectionString: Boolean(mssql.connectionString),
        connectionStringMasked: mssql.connectionString
          ? maskSqlConnectionString(mssql.connectionString)
          : null,
        host: mssql.host,
        port: mssql.port,
        user: mssql.user,
        hasPassword: Boolean(mssql.password),
        database: mssql.database,
        encrypt: mssql.encrypt,
        trustServerCertificate: mssql.trustServerCertificate,
        allowedTables: [...mssql.allowedTables],
        status: {
          connected: this.sqlClient?.connected ?? false,
          target: this.sqlClient?.target ?? null,
        },
      },
      mongo: {
        enabled: mongo.enabled,
        mode: mongo.mode,
        hasUri: Boolean(mongo.uri),
        uriMasked: mongo.uri ? maskMongoUri(mongo.uri) : null,
        host: mongo.host,
        port: mongo.port,
        user: mongo.user,
        hasPassword: Boolean(mongo.password),
        database: mongo.database,
        authSource: mongo.authSource,
        allowedCollections: [...mongo.allowedCollections],
        status: {
          connected: this.mongoClient?.connected ?? false,
          target: this.mongoClient?.target ?? null,
        },
      },
      pg: {
        enabled: pg.enabled,
        mode: pg.mode,
        hasConnectionString: Boolean(pg.connectionString),
        connectionStringMasked: pg.connectionString
          ? maskPgConnectionString(pg.connectionString)
          : null,
        host: pg.host,
        port: pg.port,
        user: pg.user,
        hasPassword: Boolean(pg.password),
        database: pg.database,
        ssl: pg.ssl,
        rejectUnauthorized: pg.rejectUnauthorized,
        allowedTables: [...pg.allowedTables],
        status: {
          connected: this.pgClient?.connected ?? false,
          target: this.pgClient?.target ?? null,
        },
      },
    };
  }

  warmup(): void {
    this.warmupSqlClient(this.sqlClient);
    this.warmupMongoClient(this.mongoClient);
    this.warmupPgClient(this.pgClient);
  }

  private warmupSqlClient(client: SqlServerClient | undefined): void {
    if (!client) {
      return;
    }
    void client
      .getPool()
      .then(() => {
        console.log(`[SQL] Connected to ${client.target}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[SQL] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${client.target}`,
          err,
        );
      });
  }

  private warmupMongoClient(client: MongoDbClient | undefined): void {
    if (!client) {
      return;
    }
    void client
      .connect()
      .then(() => {
        console.log(`[Mongo] Connected to ${client.target}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[Mongo] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${client.target}`,
          err,
        );
      });
  }

  private warmupPgClient(client: PostgresClient | undefined): void {
    if (!client) {
      return;
    }
    void client
      .connect()
      .then(() => {
        console.log(`[PG] Connected to ${client.target}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[PG] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${client.target}`,
          err,
        );
      });
  }

  async closeAll(): Promise<void> {
    if (this.sqlClient) {
      try {
        await this.sqlClient.close();
        console.log('[SQL] Connection pool closed.');
      } catch (err) {
        console.error('[SQL] Error closing connection pool:', err);
      }
    }

    if (this.mongoClient) {
      try {
        await this.mongoClient.close();
        console.log('[Mongo] Client connection closed.');
      } catch (err) {
        console.error('[Mongo] Error closing client connection:', err);
      }
    }

    if (this.pgClient) {
      try {
        await this.pgClient.close();
        console.log('[PG] Connection pool closed.');
      } catch (err) {
        console.error('[PG] Error closing connection pool:', err);
      }
    }
  }

  private mergeMssql(base: MssqlSettings, patch: MssqlSettingsPatch): MssqlSettings {
    const nextConnectionString = patch.clearConnectionString
      ? ''
      : patch.connectionString !== undefined && patch.connectionString.trim() !== ''
        ? patch.connectionString.trim()
        : base.connectionString;

    const nextPassword = patch.clearPassword
      ? ''
      : patch.password !== undefined && patch.password !== ''
        ? patch.password
        : base.password;

    return {
      enabled: patch.enabled !== undefined ? patch.enabled : base.enabled,
      mode: patch.mode !== undefined ? patch.mode : base.mode,
      connectionString: nextConnectionString,
      host: patch.host !== undefined ? patch.host : base.host,
      port: patch.port !== undefined ? patch.port : base.port,
      user: patch.user !== undefined ? patch.user : base.user,
      password: nextPassword,
      database: patch.database !== undefined ? patch.database : base.database,
      encrypt: patch.encrypt !== undefined ? patch.encrypt : base.encrypt,
      trustServerCertificate:
        patch.trustServerCertificate !== undefined
          ? patch.trustServerCertificate
          : base.trustServerCertificate,
      allowedTables:
        patch.allowedTables !== undefined ? patch.allowedTables : [...base.allowedTables],
    };
  }

  private mergeMongo(base: MongoSettings, patch: MongoSettingsPatch): MongoSettings {
    const nextUri = patch.clearUri
      ? ''
      : patch.uri !== undefined && patch.uri.trim() !== ''
        ? patch.uri.trim()
        : base.uri;

    const nextPassword = patch.clearPassword
      ? ''
      : patch.password !== undefined && patch.password !== ''
        ? patch.password
        : base.password;

    return {
      enabled: patch.enabled !== undefined ? patch.enabled : base.enabled,
      mode: patch.mode !== undefined ? patch.mode : base.mode,
      uri: nextUri,
      host: patch.host !== undefined ? patch.host : base.host,
      port: patch.port !== undefined ? patch.port : base.port,
      user: patch.user !== undefined ? patch.user : base.user,
      password: nextPassword,
      database: patch.database !== undefined ? patch.database : base.database,
      authSource: patch.authSource !== undefined ? patch.authSource : base.authSource,
      allowedCollections:
        patch.allowedCollections !== undefined
          ? patch.allowedCollections
          : [...base.allowedCollections],
    };
  }

  private mergePg(base: PgSettings, patch: PgSettingsPatch): PgSettings {
    const nextConnectionString = patch.clearConnectionString
      ? ''
      : patch.connectionString !== undefined && patch.connectionString.trim() !== ''
        ? patch.connectionString.trim()
        : base.connectionString;

    const nextPassword = patch.clearPassword
      ? ''
      : patch.password !== undefined && patch.password !== ''
        ? patch.password
        : base.password;

    return {
      enabled: patch.enabled !== undefined ? patch.enabled : base.enabled,
      mode: patch.mode !== undefined ? patch.mode : base.mode,
      connectionString: nextConnectionString,
      host: patch.host !== undefined ? patch.host : base.host,
      port: patch.port !== undefined ? patch.port : base.port,
      user: patch.user !== undefined ? patch.user : base.user,
      password: nextPassword,
      database: patch.database !== undefined ? patch.database : base.database,
      ssl: patch.ssl !== undefined ? patch.ssl : base.ssl,
      rejectUnauthorized:
        patch.rejectUnauthorized !== undefined ? patch.rejectUnauthorized : base.rejectUnauthorized,
      allowedTables:
        patch.allowedTables !== undefined ? patch.allowedTables : [...base.allowedTables],
    };
  }

  private persistAtomically(validated: DatabasesData): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  private enqueueWrite<T>(fn: () => Promise<T> | T): Promise<T> {
    const task = this.writeChain.then(() => fn());
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private applyMssqlSwap(nextData: DatabasesData): void {
    const nextSqlClient = this.isProviderAllowedByEnv('mssql')
      ? buildSqlClient(nextData.mssql)
      : undefined;
    const prevSqlClient = this.sqlClient;
    this.sqlClient = nextSqlClient;

    if (prevSqlClient) {
      void prevSqlClient.close().catch((err: unknown) => {
        console.error('[SQL] Error closing previous connection pool:', err);
      });
    }

    this.warmupSqlClient(nextSqlClient);
  }

  private applyMongoSwap(nextData: DatabasesData): void {
    const nextMongoClient = this.isProviderAllowedByEnv('mongo')
      ? buildMongoClient(nextData.mongo)
      : undefined;
    const prevMongoClient = this.mongoClient;
    this.mongoClient = nextMongoClient;

    if (prevMongoClient) {
      void prevMongoClient.close().catch((err: unknown) => {
        console.error('[Mongo] Error closing previous client connection:', err);
      });
    }

    this.warmupMongoClient(nextMongoClient);
  }

  private applyPgSwap(nextData: DatabasesData): void {
    const nextPgClient = this.isProviderAllowedByEnv('pg')
      ? buildPgClient(nextData.pg)
      : undefined;
    const prevPgClient = this.pgClient;
    this.pgClient = nextPgClient;

    if (prevPgClient) {
      void prevPgClient.close().catch((err: unknown) => {
        console.error('[PG] Error closing previous connection pool:', err);
      });
    }

    this.warmupPgClient(nextPgClient);
  }

  reloadFromDisk(targetProvider?: McpProvider): void {
    const nextData = readDatabasesFile(this.filePath);
    this.data = nextData;

    if (!targetProvider || targetProvider === 'mssql') {
      if (this.isProviderAllowedByEnv('mssql')) {
        this.applyMssqlSwap(nextData);
      }
    }
    if (!targetProvider || targetProvider === 'mongo') {
      if (this.isProviderAllowedByEnv('mongo')) {
        this.applyMongoSwap(nextData);
      }
    }
    if (!targetProvider || targetProvider === 'pg') {
      if (this.isProviderAllowedByEnv('pg')) {
        this.applyPgSwap(nextData);
      }
    }
  }

  async updateMssql(patch: MssqlSettingsPatch): Promise<MaskedMssqlConfig> {
    return this.enqueueWrite(() => {
      const mergedMssql = this.mergeMssql(this.data.mssql, patch);
      const validated = validateDatabasesData({
        mssql: mergedMssql,
        mongo: this.data.mongo,
        pg: this.data.pg,
      });

      const nextSqlClient = this.isProviderAllowedByEnv('mssql')
        ? buildSqlClient(validated.mssql)
        : undefined;
      this.persistAtomically(validated);

      const prevSqlClient = this.sqlClient;
      this.data = validated;
      this.sqlClient = nextSqlClient;

      if (prevSqlClient) {
        void prevSqlClient.close().catch((err: unknown) => {
          console.error('[SQL] Error closing previous connection pool:', err);
        });
      }

      this.warmupSqlClient(nextSqlClient);
      this.notifyChange('mssql');
      return this.getMaskedConfig().mssql;
    });
  }

  async updateMongo(patch: MongoSettingsPatch): Promise<MaskedMongoConfig> {
    return this.enqueueWrite(() => {
      const mergedMongo = this.mergeMongo(this.data.mongo, patch);
      const validated = validateDatabasesData({
        mssql: this.data.mssql,
        mongo: mergedMongo,
        pg: this.data.pg,
      });

      const nextMongoClient = this.isProviderAllowedByEnv('mongo')
        ? buildMongoClient(validated.mongo)
        : undefined;
      this.persistAtomically(validated);

      const prevMongoClient = this.mongoClient;
      this.data = validated;
      this.mongoClient = nextMongoClient;

      if (prevMongoClient) {
        void prevMongoClient.close().catch((err: unknown) => {
          console.error('[Mongo] Error closing previous client connection:', err);
        });
      }

      this.warmupMongoClient(nextMongoClient);
      this.notifyChange('mongo');
      return this.getMaskedConfig().mongo;
    });
  }

  async updatePg(patch: PgSettingsPatch): Promise<MaskedPgConfig> {
    return this.enqueueWrite(() => {
      const mergedPg = this.mergePg(this.data.pg, patch);
      const validated = validateDatabasesData({
        mssql: this.data.mssql,
        mongo: this.data.mongo,
        pg: mergedPg,
      });

      const nextPgClient = this.isProviderAllowedByEnv('pg')
        ? buildPgClient(validated.pg)
        : undefined;
      this.persistAtomically(validated);

      const prevPgClient = this.pgClient;
      this.data = validated;
      this.pgClient = nextPgClient;

      if (prevPgClient) {
        void prevPgClient.close().catch((err: unknown) => {
          console.error('[PG] Error closing previous connection pool:', err);
        });
      }

      this.warmupPgClient(nextPgClient);
      this.notifyChange('pg');
      return this.getMaskedConfig().pg;
    });
  }

  async testMssql(patch: MssqlSettingsPatch): Promise<ConnectionTestResult> {
    let tempClient: SqlServerClient | undefined;
    try {
      const merged = this.mergeMssql(this.data.mssql, { ...patch, enabled: true });
      const parsed = MssqlSettingsSchema.safeParse(merged);
      if (!parsed.success) {
        return {
          ok: false,
          error: formatZodIssues(parsed.error.issues),
        };
      }

      tempClient = buildSqlClient(parsed.data);
      if (!tempClient) {
        return { ok: false, error: 'MSSQL client could not be constructed.' };
      }

      await tempClient.getPool();
      return {
        ok: true,
        target: tempClient.target,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    } finally {
      if (tempClient) {
        await tempClient.close().catch(() => undefined);
      }
    }
  }

  async testMongo(patch: MongoSettingsPatch): Promise<ConnectionTestResult> {
    let tempClient: MongoDbClient | undefined;
    try {
      const merged = this.mergeMongo(this.data.mongo, { ...patch, enabled: true });
      const parsed = MongoSettingsSchema.safeParse(merged);
      if (!parsed.success) {
        return {
          ok: false,
          error: formatZodIssues(parsed.error.issues),
        };
      }

      tempClient = buildMongoClient(parsed.data);
      if (!tempClient) {
        return { ok: false, error: 'MongoDB client could not be constructed.' };
      }

      await tempClient.connect();
      return {
        ok: true,
        target: tempClient.target,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    } finally {
      if (tempClient) {
        await tempClient.close().catch(() => undefined);
      }
    }
  }

  async testPg(patch: PgSettingsPatch): Promise<ConnectionTestResult> {
    let tempClient: PostgresClient | undefined;
    try {
      const merged = this.mergePg(this.data.pg, { ...patch, enabled: true });
      const parsed = PgSettingsSchema.safeParse(merged);
      if (!parsed.success) {
        return {
          ok: false,
          error: formatZodIssues(parsed.error.issues),
        };
      }

      tempClient = buildPgClient(parsed.data);
      if (!tempClient) {
        return { ok: false, error: 'PostgreSQL client could not be constructed.' };
      }

      await tempClient.connect();
      return {
        ok: true,
        target: tempClient.target,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: msg };
    } finally {
      if (tempClient) {
        await tempClient.close().catch(() => undefined);
      }
    }
  }
}

export function getDefaultDatabasesFilePath(): string {
  return path.resolve(process.cwd(), 'data', 'databases.json');
}

function readDatabasesFile(filePath: string): DatabasesData {
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `Databases file not found at "${filePath}". Copy data/databases.example.json to data/databases.json and configure your databases.`,
    );
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to read databases file "${filePath}": ${msg}`);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON in databases file "${filePath}": ${msg}`);
  }

  return validateDatabasesData(parsedJson);
}

/**
 * Loads and validates data/databases.json synchronously on startup.
 * Throws immediately if the file is missing, invalid JSON, or fails validation.
 */
export function loadDatabaseManager(
  filePath = getDefaultDatabasesFilePath(),
  allowedProviders: Set<McpProvider> | null = null,
): DatabaseManager {
  const validated = readDatabasesFile(filePath);
  return new DatabaseManager(filePath, validated, allowedProviders);
}
