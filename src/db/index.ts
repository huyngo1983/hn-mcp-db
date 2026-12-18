import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  formatZodIssues,
  readJsonFileOrThrow,
  writeJsonFileAtomically,
} from '../lib/utils.js';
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
  databaseId?: string;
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

export class DatabaseConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseConflictError';
  }
}

export class DatabaseNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DatabaseNotFoundError';
  }
}

const stringListSchema = z
  .array(z.string().trim())
  .optional()
  .default([])
  .transform((items) => items.filter((item) => item.length > 0));

const connectionIdSchema = z
  .string()
  .trim()
  .min(1, 'Database id is required')
  .max(64, 'Database id must be at most 64 characters')
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    'Database id may only contain letters, numbers, ".", "_", and "-"',
  );

const connectionNameSchema = z
  .string()
  .trim()
  .min(1, 'Database name is required')
  .max(120, 'Database name must be at most 120 characters');

const connectionDescriptionSchema = z
  .string()
  .trim()
  .max(500, 'Database description must be at most 500 characters')
  .optional()
  .default('');

// -----------------------------------------------------------------------------
// Legacy v1 Schemas (kept for automatic v1 -> v2 migration)
// -----------------------------------------------------------------------------

const MssqlBaseFields = {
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
};

const MongoBaseFields = {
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
};

const PgBaseFields = {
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
};

function validateMssqlEnabledFields(
  val: z.infer<z.ZodObject<typeof MssqlBaseFields>>,
  ctx: z.RefinementCtx,
): void {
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
}

function validateMongoEnabledFields(
  val: z.infer<z.ZodObject<typeof MongoBaseFields>>,
  ctx: z.RefinementCtx,
): void {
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
}

function validatePgEnabledFields(
  val: z.infer<z.ZodObject<typeof PgBaseFields>>,
  ctx: z.RefinementCtx,
): void {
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
}

export const MssqlSettingsSchema = z.object(MssqlBaseFields).superRefine(validateMssqlEnabledFields);
export const MongoSettingsSchema = z.object(MongoBaseFields).superRefine(validateMongoEnabledFields);
export const PgSettingsSchema = z.object(PgBaseFields).superRefine(validatePgEnabledFields);

export const DatabasesDataV1Schema = z.object({
  mssql: z.preprocess((v) => v ?? {}, MssqlSettingsSchema),
  mongo: z.preprocess((v) => v ?? {}, MongoSettingsSchema),
  pg: z.preprocess((v) => v ?? {}, PgSettingsSchema),
});

export type MssqlSettings = z.infer<typeof MssqlSettingsSchema>;
export type MongoSettings = z.infer<typeof MongoSettingsSchema>;
export type PgSettings = z.infer<typeof PgSettingsSchema>;
export type DatabasesDataV1 = z.infer<typeof DatabasesDataV1Schema>;

// -----------------------------------------------------------------------------
// Version 2 Schemas (Multiple Named Connections per Provider)
// -----------------------------------------------------------------------------

const CommonConnectionFields = {
  id: connectionIdSchema,
  name: connectionNameSchema,
  description: connectionDescriptionSchema,
};

export const MssqlConnectionBaseSchema = z.object({
  ...CommonConnectionFields,
  provider: z.literal('mssql'),
  ...MssqlBaseFields,
});

export const MongoConnectionBaseSchema = z.object({
  ...CommonConnectionFields,
  provider: z.literal('mongo'),
  ...MongoBaseFields,
});

export const PgConnectionBaseSchema = z.object({
  ...CommonConnectionFields,
  provider: z.literal('pg'),
  ...PgBaseFields,
});

export const DatabaseConnectionSchema = z
  .discriminatedUnion('provider', [
    MssqlConnectionBaseSchema,
    MongoConnectionBaseSchema,
    PgConnectionBaseSchema,
  ])
  .superRefine((val, ctx) => {
    if (val.provider === 'mssql') {
      validateMssqlEnabledFields(val, ctx);
    } else if (val.provider === 'mongo') {
      validateMongoEnabledFields(val, ctx);
    } else {
      validatePgEnabledFields(val, ctx);
    }
  });

export const DatabasesDataV2Schema = z.object({
  version: z.literal(2),
  connections: z.array(DatabaseConnectionSchema).default([]),
});

export type MssqlConnectionConfig = z.infer<typeof MssqlConnectionBaseSchema>;
export type MongoConnectionConfig = z.infer<typeof MongoConnectionBaseSchema>;
export type PgConnectionConfig = z.infer<typeof PgConnectionBaseSchema>;
export type DatabaseConnectionConfig = z.infer<typeof DatabaseConnectionSchema>;
export type DatabasesDataV2 = z.infer<typeof DatabasesDataV2Schema>;

export interface MssqlSettingsPatch {
  name?: string;
  description?: string;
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
  name?: string;
  description?: string;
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
  name?: string;
  description?: string;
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

export type CreateConnectionInput =
  | ({ id: string; name: string; description?: string; provider: 'mssql' } & MssqlSettingsPatch)
  | ({ id: string; name: string; description?: string; provider: 'mongo' } & MongoSettingsPatch)
  | ({ id: string; name: string; description?: string; provider: 'pg' } & PgSettingsPatch);

export type UpdateConnectionPatch =
  | ({ provider?: 'mssql' } & MssqlSettingsPatch)
  | ({ provider?: 'mongo' } & MongoSettingsPatch)
  | ({ provider?: 'pg' } & PgSettingsPatch);

export interface ConnectionStatusInfo {
  connected: boolean;
  target: string | null;
}

export interface MaskedMssqlConnection {
  id: string;
  name: string;
  description: string;
  provider: 'mssql';
  enabled: boolean;
  envAllowed: boolean;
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
  status: ConnectionStatusInfo;
}

export interface MaskedMongoConnection {
  id: string;
  name: string;
  description: string;
  provider: 'mongo';
  enabled: boolean;
  envAllowed: boolean;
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
  status: ConnectionStatusInfo;
}

export interface MaskedPgConnection {
  id: string;
  name: string;
  description: string;
  provider: 'pg';
  enabled: boolean;
  envAllowed: boolean;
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
  status: ConnectionStatusInfo;
}

export type MaskedDatabaseConnection =
  | MaskedMssqlConnection
  | MaskedMongoConnection
  | MaskedPgConnection;

export interface MaskedDatabasesConfig {
  version: 2;
  connections: MaskedDatabaseConnection[];
}

export interface McpDatabaseEntry {
  id: string;
  name: string;
  provider: McpProvider;
  description: string;
}

export interface ScopedMcpClients {
  databases: McpDatabaseEntry[];
  mssql: Map<string, SqlServerClient>;
  mongo: Map<string, MongoDbClient>;
  pg: Map<string, PostgresClient>;
}

export interface DatabaseHealthEntry {
  id: string;
  name: string;
  provider: McpProvider;
  enabled: boolean;
  envAllowed: boolean;
  connected: boolean;
}

export interface DatabaseHealthStatus {
  allowedProviders: McpProvider[] | null;
  allowedDatabases: string[] | null;
  providers: McpProvider[];
  databases: DatabaseHealthEntry[];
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

export interface DatabaseChangeEvent {
  databaseId: string;
  provider: McpProvider;
  action: 'created' | 'updated' | 'deleted';
}

type AnyDbClient = SqlServerClient | MongoDbClient | PostgresClient;

interface ManagedDbClient {
  id: string;
  name: string;
  description: string;
  provider: McpProvider;
  client: AnyDbClient;
}

export function validateDatabasesDataV2(raw: unknown): DatabasesDataV2 {
  const parsed = DatabasesDataV2Schema.safeParse(raw);
  if (!parsed.success) {
    throw new DatabaseValidationError(
      `Invalid databases configuration: ${formatZodIssues(parsed.error.issues)}`,
    );
  }

  const seenIds = new Set<string>();
  for (const conn of parsed.data.connections) {
    if (seenIds.has(conn.id)) {
      throw new DatabaseConflictError(`Duplicate database connection id: "${conn.id}"`);
    }
    seenIds.add(conn.id);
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

function buildSqlClient(settings: MssqlConnectionConfig): SqlServerClient | undefined {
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
    return new SqlServerClient(dbConfig, allowedTables, settings.id);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseValidationError(msg);
  }
}

function buildMongoClient(settings: MongoConnectionConfig): MongoDbClient | undefined {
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
      databaseId: settings.id,
      uri,
      database: settings.database || undefined,
      allowedCollections,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new DatabaseValidationError(msg);
  }
}

function buildPgClient(settings: PgConnectionConfig): PostgresClient | undefined {
  if (!settings.enabled) {
    return undefined;
  }

  const allowedTables = new Set(settings.allowedTables.map((item) => item.toLowerCase()));
  const pgConfig: PgConfig =
    settings.mode === 'connectionString'
      ? {
          databaseId: settings.id,
          mode: 'connectionString',
          connectionString: settings.connectionString,
          ssl: settings.ssl,
          rejectUnauthorized: settings.rejectUnauthorized,
          allowedTables,
        }
      : {
          databaseId: settings.id,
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

function buildClientForConnection(conn: DatabaseConnectionConfig): AnyDbClient | undefined {
  if (conn.provider === 'mssql') {
    return buildSqlClient(conn);
  }
  if (conn.provider === 'mongo') {
    return buildMongoClient(conn);
  }
  return buildPgClient(conn);
}

function cloneConnection(conn: DatabaseConnectionConfig): DatabaseConnectionConfig {
  if (conn.provider === 'mssql') {
    return { ...conn, allowedTables: [...conn.allowedTables] };
  }
  if (conn.provider === 'mongo') {
    return { ...conn, allowedCollections: [...conn.allowedCollections] };
  }
  return { ...conn, allowedTables: [...conn.allowedTables] };
}

/**
 * Manages multiple named SQL Server, MongoDB, and PostgreSQL connections backed by data/databases.json (v2).
 */
export class DatabaseManager {
  private readonly filePath: string;
  private readonly allowedProviders: Set<McpProvider> | null;
  private readonly allowedDatabases: Set<string> | null;
  private data: DatabasesDataV2;
  private readonly clients = new Map<string, ManagedDbClient>();
  private writeChain: Promise<void> = Promise.resolve();
  private onChangeHandler?: (event: DatabaseChangeEvent) => void | Promise<void>;

  constructor(
    filePath: string,
    initialData: DatabasesDataV2,
    allowedProviders: Set<McpProvider> | null = null,
    allowedDatabases: Set<string> | null = null,
  ) {
    this.filePath = filePath;
    this.allowedProviders = allowedProviders;
    this.allowedDatabases = allowedDatabases;
    this.data = initialData;

    for (const conn of initialData.connections) {
      if (!this.isConnectionAllowedByEnv(conn)) {
        continue;
      }
      const client = buildClientForConnection(conn);
      if (client) {
        this.clients.set(conn.id, {
          id: conn.id,
          name: conn.name,
          description: conn.description,
          provider: conn.provider,
          client,
        });
      }
    }
  }

  isProviderAllowedByEnv(provider: McpProvider): boolean {
    return this.allowedProviders === null || this.allowedProviders.has(provider);
  }

  isDatabaseAllowedByEnv(id: string): boolean {
    return this.allowedDatabases === null || this.allowedDatabases.has(id);
  }

  isConnectionAllowedByEnv(conn: Pick<DatabaseConnectionConfig, 'id' | 'provider'>): boolean {
    return this.isProviderAllowedByEnv(conn.provider) && this.isDatabaseAllowedByEnv(conn.id);
  }

  setOnChange(handler: (event: DatabaseChangeEvent) => void | Promise<void>): void {
    this.onChangeHandler = handler;
  }

  private notifyChange(event: DatabaseChangeEvent): void {
    if (!this.onChangeHandler) {
      return;
    }
    void Promise.resolve(this.onChangeHandler(event)).catch((err: unknown) => {
      console.error(`[DB] onChange hook error for ${event.databaseId}:`, err);
    });
  }

  getFilePath(): string {
    return this.filePath;
  }

  getScopedClients(allowedDatabases?: readonly string[]): ScopedMcpClients {
    const accountFilter =
      allowedDatabases && allowedDatabases.length > 0 ? new Set(allowedDatabases) : null;

    const databases: McpDatabaseEntry[] = [];
    const mssql = new Map<string, SqlServerClient>();
    const mongo = new Map<string, MongoDbClient>();
    const pg = new Map<string, PostgresClient>();

    for (const conn of this.data.connections) {
      const managed = this.clients.get(conn.id);
      if (!managed) {
        continue;
      }
      if (accountFilter && !accountFilter.has(managed.id)) {
        continue;
      }
      databases.push({
        id: managed.id,
        name: managed.name,
        provider: managed.provider,
        description: managed.description,
      });

      if (managed.provider === 'mssql') {
        mssql.set(managed.id, managed.client as SqlServerClient);
      } else if (managed.provider === 'mongo') {
        mongo.set(managed.id, managed.client as MongoDbClient);
      } else {
        pg.set(managed.id, managed.client as PostgresClient);
      }
    }

    return { databases, mssql, mongo, pg };
  }

  getEnabledProviders(): McpProvider[] {
    const seen = new Set<McpProvider>();
    for (const managed of this.clients.values()) {
      seen.add(managed.provider);
    }
    return Array.from(seen);
  }

  getLocalAllowedConnectionIds(): string[] {
    return this.data.connections
      .filter((conn) => this.isConnectionAllowedByEnv(conn))
      .map((conn) => conn.id);
  }

  getHealthStatus(): DatabaseHealthStatus {
    const databases: DatabaseHealthEntry[] = this.data.connections.map((conn) => {
      const envAllowed = this.isConnectionAllowedByEnv(conn);
      const managed = this.clients.get(conn.id);
      return {
        id: conn.id,
        name: conn.name,
        provider: conn.provider,
        enabled: conn.enabled,
        envAllowed,
        connected: managed?.client.connected ?? false,
      };
    });

    const summarizeProvider = (provider: McpProvider) => {
      const active = Array.from(this.clients.values()).filter((m) => m.provider === provider);
      return {
        enabled: active.length > 0,
        connected: active.some((m) => m.client.connected),
      };
    };

    return {
      allowedProviders:
        this.allowedProviders === null ? null : Array.from(this.allowedProviders),
      allowedDatabases:
        this.allowedDatabases === null ? null : Array.from(this.allowedDatabases),
      providers: this.getEnabledProviders(),
      databases,
      sql: summarizeProvider('mssql'),
      mongo: summarizeProvider('mongo'),
      pg: summarizeProvider('pg'),
    };
  }

  private maskConnection(conn: DatabaseConnectionConfig): MaskedDatabaseConnection {
    const managed = this.clients.get(conn.id);
    const status: ConnectionStatusInfo = {
      connected: managed?.client.connected ?? false,
      target: managed?.client.target ?? null,
    };
    const envAllowed = this.isConnectionAllowedByEnv(conn);

    if (conn.provider === 'mssql') {
      return {
        id: conn.id,
        name: conn.name,
        description: conn.description,
        provider: 'mssql',
        enabled: conn.enabled,
        envAllowed,
        mode: conn.mode,
        hasConnectionString: Boolean(conn.connectionString),
        connectionStringMasked: conn.connectionString
          ? maskSqlConnectionString(conn.connectionString)
          : null,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        hasPassword: Boolean(conn.password),
        database: conn.database,
        encrypt: conn.encrypt,
        trustServerCertificate: conn.trustServerCertificate,
        allowedTables: [...conn.allowedTables],
        status,
      };
    }

    if (conn.provider === 'mongo') {
      return {
        id: conn.id,
        name: conn.name,
        description: conn.description,
        provider: 'mongo',
        enabled: conn.enabled,
        envAllowed,
        mode: conn.mode,
        hasUri: Boolean(conn.uri),
        uriMasked: conn.uri ? maskMongoUri(conn.uri) : null,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        hasPassword: Boolean(conn.password),
        database: conn.database,
        authSource: conn.authSource,
        allowedCollections: [...conn.allowedCollections],
        status,
      };
    }

    return {
      id: conn.id,
      name: conn.name,
      description: conn.description,
      provider: 'pg',
      enabled: conn.enabled,
      envAllowed,
      mode: conn.mode,
      hasConnectionString: Boolean(conn.connectionString),
      connectionStringMasked: conn.connectionString
        ? maskPgConnectionString(conn.connectionString)
        : null,
      host: conn.host,
      port: conn.port,
      user: conn.user,
      hasPassword: Boolean(conn.password),
      database: conn.database,
      ssl: conn.ssl,
      rejectUnauthorized: conn.rejectUnauthorized,
      allowedTables: [...conn.allowedTables],
      status,
    };
  }

  getMaskedConfig(): MaskedDatabasesConfig {
    return {
      version: 2,
      connections: this.data.connections.map((conn) => this.maskConnection(conn)),
    };
  }

  warmup(): void {
    for (const managed of this.clients.values()) {
      this.warmupManagedClient(managed);
    }
  }

  private warmupManagedClient(managed: ManagedDbClient | undefined): void {
    if (!managed) {
      return;
    }

    if (managed.provider === 'mssql') {
      const sqlClient = managed.client as SqlServerClient;
      void sqlClient
        .getPool()
        .then(() => {
          console.log(`[SQL][${managed.id}] Connected to ${sqlClient.target}`);
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[SQL][${managed.id}] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${sqlClient.target}`,
            err,
          );
        });
      return;
    }

    if (managed.provider === 'mongo') {
      const mongoClient = managed.client as MongoDbClient;
      void mongoClient
        .connect()
        .then(() => {
          console.log(`[Mongo][${managed.id}] Connected to ${mongoClient.target}`);
        })
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(
            `[Mongo][${managed.id}] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${mongoClient.target}`,
            err,
          );
        });
      return;
    }

    const pgClient = managed.client as PostgresClient;
    void pgClient
      .connect()
      .then(() => {
        console.log(`[PG][${managed.id}] Connected to ${pgClient.target}`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(
          `[PG][${managed.id}] Initial connection failed (${msg}). Will retry automatically on incoming MCP tool calls. target: ${pgClient.target}`,
          err,
        );
      });
  }

  private closeClientAsync(id: string, client: AnyDbClient): void {
    void client.close().catch((err: unknown) => {
      console.error(`[DB][${id}] Error closing previous connection:`, err);
    });
  }

  async closeAll(): Promise<void> {
    const entries = Array.from(this.clients.entries());
    this.clients.clear();

    await Promise.all(
      entries.map(async ([id, managed]) => {
        try {
          await managed.client.close();
          console.log(`[DB][${id}] Connection closed.`);
        } catch (err) {
          console.error(`[DB][${id}] Error closing connection:`, err);
        }
      }),
    );
  }

  private mergeMssql(base: MssqlConnectionConfig, patch: MssqlSettingsPatch): MssqlConnectionConfig {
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
      id: base.id,
      name: patch.name !== undefined ? patch.name : base.name,
      description: patch.description !== undefined ? patch.description : base.description,
      provider: 'mssql',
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

  private mergeMongo(base: MongoConnectionConfig, patch: MongoSettingsPatch): MongoConnectionConfig {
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
      id: base.id,
      name: patch.name !== undefined ? patch.name : base.name,
      description: patch.description !== undefined ? patch.description : base.description,
      provider: 'mongo',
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

  private mergePg(base: PgConnectionConfig, patch: PgSettingsPatch): PgConnectionConfig {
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
      id: base.id,
      name: patch.name !== undefined ? patch.name : base.name,
      description: patch.description !== undefined ? patch.description : base.description,
      provider: 'pg',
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

  private persistAtomically(validated: DatabasesDataV2): void {
    writeJsonFileAtomically(this.filePath, validated);
  }

  private enqueueWrite<T>(fn: () => Promise<T> | T): Promise<T> {
    const task = this.writeChain.then(() => fn());
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  private swapSingleConnection(conn: DatabaseConnectionConfig | undefined, id: string): void {
    const prev = this.clients.get(id);
    if (prev) {
      this.clients.delete(id);
      this.closeClientAsync(id, prev.client);
    }

    if (!conn || !this.isConnectionAllowedByEnv(conn)) {
      return;
    }

    const nextClient = buildClientForConnection(conn);
    if (nextClient) {
      const managed: ManagedDbClient = {
        id: conn.id,
        name: conn.name,
        description: conn.description,
        provider: conn.provider,
        client: nextClient,
      };
      this.clients.set(conn.id, managed);
      this.warmupManagedClient(managed);
    }
  }

  reloadFromDisk(targetDatabaseId?: string): void {
    const nextData = readAndMigrateDatabasesFile(this.filePath);
    this.data = nextData;

    if (targetDatabaseId) {
      const targetConn = nextData.connections.find((c) => c.id === targetDatabaseId);
      this.swapSingleConnection(targetConn, targetDatabaseId);
      return;
    }

    // Full reconciliation
    const nextIds = new Set(nextData.connections.map((c) => c.id));
    for (const existingId of Array.from(this.clients.keys())) {
      if (!nextIds.has(existingId)) {
        const prev = this.clients.get(existingId);
        this.clients.delete(existingId);
        if (prev) {
          this.closeClientAsync(existingId, prev.client);
        }
      }
    }

    for (const conn of nextData.connections) {
      this.swapSingleConnection(conn, conn.id);
    }
  }

  async createConnection(input: CreateConnectionInput): Promise<MaskedDatabaseConnection> {
    return this.enqueueWrite(() => {
      const id = input.id.trim();
      if (this.data.connections.some((c) => c.id === id)) {
        throw new DatabaseConflictError(`Database connection "${id}" already exists.`);
      }

      const parsedConn = DatabaseConnectionSchema.safeParse(input);
      if (!parsedConn.success) {
        throw new DatabaseValidationError(
          `Invalid database connection: ${formatZodIssues(parsedConn.error.issues)}`,
        );
      }

      const nextConnections = [...this.data.connections.map(cloneConnection), parsedConn.data];
      const validated = validateDatabasesDataV2({
        version: 2,
        connections: nextConnections,
      });

      this.persistAtomically(validated);
      this.data = validated;
      this.swapSingleConnection(parsedConn.data, parsedConn.data.id);
      this.notifyChange({
        databaseId: parsedConn.data.id,
        provider: parsedConn.data.provider,
        action: 'created',
      });
      return this.maskConnection(parsedConn.data);
    });
  }

  async updateConnection(
    id: string,
    patch: UpdateConnectionPatch,
  ): Promise<MaskedDatabaseConnection> {
    return this.enqueueWrite(() => {
      const index = this.data.connections.findIndex((c) => c.id === id);
      if (index === -1) {
        throw new DatabaseNotFoundError(`Database connection "${id}" was not found.`);
      }

      const existing = this.data.connections[index];
      if (patch.provider !== undefined && patch.provider !== existing.provider) {
        throw new DatabaseValidationError(
          `Cannot change provider of existing connection "${id}" (${existing.provider} -> ${patch.provider}).`,
        );
      }

      let mergedRaw: DatabaseConnectionConfig;
      if (existing.provider === 'mssql') {
        mergedRaw = this.mergeMssql(existing, patch as MssqlSettingsPatch);
      } else if (existing.provider === 'mongo') {
        mergedRaw = this.mergeMongo(existing, patch as MongoSettingsPatch);
      } else {
        mergedRaw = this.mergePg(existing, patch as PgSettingsPatch);
      }

      const parsedConn = DatabaseConnectionSchema.safeParse(mergedRaw);
      if (!parsedConn.success) {
        throw new DatabaseValidationError(
          `Invalid database connection: ${formatZodIssues(parsedConn.error.issues)}`,
        );
      }

      const nextConnections = this.data.connections.map(cloneConnection);
      nextConnections[index] = parsedConn.data;
      const validated = validateDatabasesDataV2({
        version: 2,
        connections: nextConnections,
      });

      this.persistAtomically(validated);
      this.data = validated;
      this.swapSingleConnection(parsedConn.data, parsedConn.data.id);
      this.notifyChange({
        databaseId: parsedConn.data.id,
        provider: parsedConn.data.provider,
        action: 'updated',
      });
      return this.maskConnection(parsedConn.data);
    });
  }

  async deleteConnection(id: string): Promise<void> {
    return this.enqueueWrite(() => {
      const index = this.data.connections.findIndex((c) => c.id === id);
      if (index === -1) {
        throw new DatabaseNotFoundError(`Database connection "${id}" was not found.`);
      }

      const removed = this.data.connections[index];
      const nextConnections = this.data.connections
        .filter((c) => c.id !== id)
        .map(cloneConnection);
      const validated = validateDatabasesDataV2({
        version: 2,
        connections: nextConnections,
      });

      this.persistAtomically(validated);
      this.data = validated;
      this.swapSingleConnection(undefined, id);
      this.notifyChange({
        databaseId: removed.id,
        provider: removed.provider,
        action: 'deleted',
      });
    });
  }

  async testConnection(
    input: Record<string, unknown>,
    existingId?: string,
  ): Promise<ConnectionTestResult> {
    let tempClient: AnyDbClient | undefined;
    try {
      let candidateRaw: unknown;
      if (existingId) {
        const existing = this.data.connections.find((c) => c.id === existingId);
        if (!existing) {
          return { ok: false, error: `Database connection "${existingId}" was not found.` };
        }
        const rawProvider = typeof input.provider === 'string' ? input.provider : undefined;
        if (rawProvider && rawProvider !== existing.provider) {
          return {
            ok: false,
            error: `Cannot change provider of existing connection "${existingId}".`,
          };
        }

        if (existing.provider === 'mssql') {
          candidateRaw = this.mergeMssql(existing, {
            ...(input as MssqlSettingsPatch),
            enabled: true,
          });
        } else if (existing.provider === 'mongo') {
          candidateRaw = this.mergeMongo(existing, {
            ...(input as MongoSettingsPatch),
            enabled: true,
          });
        } else {
          candidateRaw = this.mergePg(existing, {
            ...(input as PgSettingsPatch),
            enabled: true,
          });
        }
      } else {
        candidateRaw = {
          ...input,
          id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : 'test-connection',
          name:
            typeof input.name === 'string' && input.name.trim()
              ? input.name.trim()
              : 'Test Connection',
          enabled: true,
        };
      }

      const parsed = DatabaseConnectionSchema.safeParse(candidateRaw);
      if (!parsed.success) {
        return {
          ok: false,
          error: formatZodIssues(parsed.error.issues),
        };
      }

      tempClient = buildClientForConnection(parsed.data);
      if (!tempClient) {
        return { ok: false, error: 'Database client could not be constructed.' };
      }

      if (parsed.data.provider === 'mssql') {
        await (tempClient as SqlServerClient).getPool();
      } else if (parsed.data.provider === 'mongo') {
        await (tempClient as MongoDbClient).connect();
      } else {
        await (tempClient as PostgresClient).connect();
      }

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

function convertV1ToV2(v1: DatabasesDataV1): DatabasesDataV2 {
  const connections: DatabaseConnectionConfig[] = [];
  if (v1.mssql) {
    connections.push({
      id: 'mssql-default',
      name: 'SQL Server (Default)',
      description: '',
      provider: 'mssql',
      ...v1.mssql,
    });
  }
  if (v1.mongo) {
    connections.push({
      id: 'mongo-default',
      name: 'MongoDB (Default)',
      description: '',
      provider: 'mongo',
      ...v1.mongo,
    });
  }
  if (v1.pg) {
    connections.push({
      id: 'pg-default',
      name: 'PostgreSQL (Default)',
      description: '',
      provider: 'pg',
      ...v1.pg,
    });
  }

  return validateDatabasesDataV2({
    version: 2,
    connections,
  });
}

export function readAndMigrateDatabasesFile(filePath: string): DatabasesDataV2 {
  const parsedJson = readJsonFileOrThrow(
    filePath,
    'Databases',
    'Copy data/databases.example.json to data/databases.json and configure your databases.',
  );

  if (
    parsedJson !== null &&
    typeof parsedJson === 'object' &&
    !Array.isArray(parsedJson) &&
    ('connections' in parsedJson || (parsedJson as { version?: unknown }).version === 2)
  ) {
    return validateDatabasesDataV2(parsedJson);
  }

  // Legacy v1 format: { mssql, mongo, pg }
  const v1Parsed = DatabasesDataV1Schema.safeParse(parsedJson);
  if (!v1Parsed.success) {
    throw new DatabaseValidationError(
      `Invalid v1 databases configuration: ${formatZodIssues(v1Parsed.error.issues)}`,
    );
  }

  const backupPath = path.join(path.dirname(filePath), 'databases.v1.backup.json');
  try {
    if (!fs.existsSync(backupPath)) {
      writeJsonFileAtomically(backupPath, parsedJson);
      console.log(`[DB] Saved v1 databases backup to "${backupPath}".`);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[DB] Could not write v1 backup to "${backupPath}" (${msg}).`);
  }

  const migrated = convertV1ToV2(v1Parsed.data);
  try {
    writeJsonFileAtomically(filePath, migrated);
    console.log(
      `[DB] Automatically migrated "${filePath}" from v1 to v2 (${migrated.connections.length} connections).`,
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[DB] Migrated "${filePath}" from v1 to v2 in memory, but could not persist to disk (${msg}).`,
    );
  }

  return migrated;
}

/**
 * Loads and validates data/databases.json synchronously on startup.
 * Automatically migrates v1 ({ mssql, mongo, pg }) files to v2 ({ version: 2, connections: [...] }).
 * Throws immediately if the file is missing, invalid JSON, or fails validation.
 */
export function loadDatabaseManager(
  filePath = getDefaultDatabasesFilePath(),
  allowedProviders: Set<McpProvider> | null = null,
  allowedDatabases: Set<string> | null = null,
): DatabaseManager {
  const validated = readAndMigrateDatabasesFile(filePath);
  return new DatabaseManager(filePath, validated, allowedProviders, allowedDatabases);
}
