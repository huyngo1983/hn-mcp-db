import sql from 'mssql';
import type { DbConfig } from './index.js';
import { executeWithQueryLog } from './logger.js';

export interface TableInfoRow {
  TABLE_SCHEMA: string;
  TABLE_NAME: string;
  TABLE_TYPE: string;
}

export interface ColumnInfoRow {
  COLUMN_NAME: string;
  DATA_TYPE: string;
  CHARACTER_MAXIMUM_LENGTH: number | null;
  NUMERIC_PRECISION: number | null;
  NUMERIC_SCALE: number | null;
  IS_NULLABLE: string;
  COLUMN_DEFAULT: string | null;
  IS_PRIMARY_KEY: boolean;
}

export interface SelectQueryResult {
  rowCount: number;
  maxRowsLimit: number;
  truncated: boolean;
  rows: Record<string, unknown>[];
}

export class SqlValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SqlValidationError';
  }
}

export const MAX_SELECT_ROWS = 100;

const FORBIDDEN_SQL_KEYWORDS = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'EXEC',
  'EXECUTE',
  'MERGE',
  'GRANT',
  'REVOKE',
  'CREATE',
  'INTO',
] as const;

const FORBIDDEN_SQL_PATTERN = new RegExp(`\\b(${FORBIDDEN_SQL_KEYWORDS.join('|')})\\b`, 'i');

export function isTableAllowed(
  schema: string,
  table: string,
  allowedTables: Set<string>,
): boolean {
  if (allowedTables.size === 0) {
    return true;
  }
  const normalizedTable = table.toLowerCase();
  const normalizedFullName = `${schema.toLowerCase()}.${normalizedTable}`;
  return allowedTables.has(normalizedFullName) || allowedTables.has(normalizedTable);
}

export function validateReadOnlySqlQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    throw new SqlValidationError('SQL query cannot be empty.');
  }

  if (trimmed.includes(';')) {
    throw new SqlValidationError(
      'Semicolons (;) are not allowed. Submit a single read-only SELECT or WITH statement.',
    );
  }

  if (trimmed.includes('--') || trimmed.includes('/*') || trimmed.includes('*/')) {
    throw new SqlValidationError(
      'SQL comments (-- or /* */) are not allowed for security reasons.',
    );
  }

  if (!/^(SELECT|WITH)\b/i.test(trimmed)) {
    throw new SqlValidationError(
      'Only read-only queries starting with SELECT or WITH are allowed.',
    );
  }

  const forbiddenMatch = trimmed.match(FORBIDDEN_SQL_PATTERN);
  if (forbiddenMatch) {
    throw new SqlValidationError(
      `Forbidden SQL keyword detected: "${forbiddenMatch[1].toUpperCase()}". Only read-only SELECT queries are permitted.`,
    );
  }

  return trimmed;
}

const DEFAULT_POOL_OPTIONS = {
  max: 10,
  min: 0,
  idleTimeoutMillis: 30_000,
} as const;

function parseOptionalBoolParam(value: string | null): boolean | undefined {
  if (value === null || value.trim() === '') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no'].includes(normalized)) {
    return false;
  }
  return undefined;
}

function parseSqlConnectionString(connectionString: string): sql.config {
  const trimmed = connectionString.trim();

  // Support URI format: mssql://user:pass@host:1433/db?encrypt=true&trustServerCertificate=true
  if (/^(mssql|sqlserver):\/\//i.test(trimmed)) {
    const parsedUrl = new URL(trimmed);
    if (!parsedUrl.hostname) {
      throw new Error('Invalid DB_CONNECTION_STRING: missing hostname in URI.');
    }

    const database = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, '')) || undefined;
    const encrypt = parseOptionalBoolParam(parsedUrl.searchParams.get('encrypt'));
    const trustServerCertificate = parseOptionalBoolParam(
      parsedUrl.searchParams.get('trustServerCertificate') ??
      parsedUrl.searchParams.get('trustservercertificate'),
    );
    const instanceName = parsedUrl.searchParams.get('instanceName') || undefined;

    return {
      server: parsedUrl.hostname,
      port: parsedUrl.port ? Number.parseInt(parsedUrl.port, 10) : 1433,
      user: parsedUrl.username ? decodeURIComponent(parsedUrl.username) : undefined,
      password: parsedUrl.password ? decodeURIComponent(parsedUrl.password) : undefined,
      database,
      pool: { ...DEFAULT_POOL_OPTIONS },
      options: {
        ...(encrypt !== undefined ? { encrypt } : {}),
        ...(trustServerCertificate !== undefined ? { trustServerCertificate } : {}),
        ...(instanceName ? { instanceName } : {}),
      },
    };
  }

  // Support ADO.NET format: Server=host,1433;Database=db;User Id=user;Password=pass;...
  const parsed = sql.ConnectionPool.parseConnectionString(trimmed);
  if (!parsed.server) {
    throw new Error(
      'Invalid DB_CONNECTION_STRING: could not determine server. Use ADO.NET ("Server=...;Database=...;") or URI ("mssql://user:pass@host:1433/db") format.',
    );
  }

  return {
    ...parsed,
    pool: {
      ...DEFAULT_POOL_OPTIONS,
      ...parsed.pool,
    },
  };
}

export class SqlServerClient {
  readonly databaseId: string;
  private readonly pool: sql.ConnectionPool;
  private readonly allowedTables: Set<string>;
  private readonly targetDescription: string;
  private connectPromise: Promise<sql.ConnectionPool> | null = null;

  constructor(dbConfig: DbConfig, allowedTables: Set<string>, databaseId = 'mssql-default') {
    this.databaseId = databaseId;
    this.allowedTables = allowedTables;

    let poolConfig: sql.config | string;
    if (dbConfig.mode === 'connectionString') {
      poolConfig = parseSqlConnectionString(dbConfig.connectionString);
      this.targetDescription = `${poolConfig.server}:${poolConfig.port ?? 1433}/${poolConfig.database ?? '(default)'} (via DB_CONNECTION_STRING)`;
      poolConfig = dbConfig.connectionString;
    } else {
      poolConfig = {
        server: dbConfig.host,
        port: dbConfig.port,
        user: dbConfig.user,
        password: dbConfig.password,
        database: dbConfig.database,
        pool: { ...DEFAULT_POOL_OPTIONS },
        options: {
          encrypt: dbConfig.encrypt,
          trustServerCertificate: dbConfig.trustServerCertificate,
        },
      };
      this.targetDescription = `${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`;
    }

    this.pool = new sql.ConnectionPool(poolConfig);
    this.pool.on('error', (err) => {
      console.error(`[SQL Pool Error][${this.databaseId}]`, err);
    });
  }

  get connected(): boolean {
    return this.pool.connected;
  }

  get target(): string {
    return this.targetDescription;
  }

  async getPool(): Promise<sql.ConnectionPool> {
    if (this.pool.connected) {
      return this.pool;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.pool.connect().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  async close(): Promise<void> {
    if (this.pool.connected || this.pool.connecting) {
      await this.pool.close();
    }
  }

  isTableAllowed(schema: string, table: string): boolean {
    return isTableAllowed(schema, table, this.allowedTables);
  }

  async listTables(schema?: string): Promise<TableInfoRow[]> {
    let query = `
      SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE
      FROM INFORMATION_SCHEMA.TABLES
    `;
    if (schema) {
      query += ' WHERE TABLE_SCHEMA = @schema';
    }
    query += ' ORDER BY TABLE_SCHEMA, TABLE_NAME';

    return executeWithQueryLog(
      {
        provider: 'mssql',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'listTables',
        query,
        ...(schema ? { params: { schema } } : {}),
        getResultCount: (rows) => rows.length,
      },
      async () => {
        const pool = await this.getPool();
        const request = pool.request();
        if (schema) {
          request.input('schema', sql.NVarChar(128), schema);
        }

        const result = await request.query<TableInfoRow>(query);
        return result.recordset.filter((row) =>
          this.isTableAllowed(row.TABLE_SCHEMA, row.TABLE_NAME),
        );
      },
    );
  }

  async describeTable(schema: string, table: string): Promise<ColumnInfoRow[]> {
    const query = `
      SELECT
        c.COLUMN_NAME,
        c.DATA_TYPE,
        c.CHARACTER_MAXIMUM_LENGTH,
        c.NUMERIC_PRECISION,
        c.NUMERIC_SCALE,
        c.IS_NULLABLE,
        c.COLUMN_DEFAULT,
        CAST(CASE WHEN pk.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS BIT) AS IS_PRIMARY_KEY
      FROM INFORMATION_SCHEMA.COLUMNS AS c
      LEFT JOIN (
        SELECT
          kcu.TABLE_SCHEMA,
          kcu.TABLE_NAME,
          kcu.COLUMN_NAME
        FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS AS tc
        INNER JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE AS kcu
          ON tc.CONSTRAINT_NAME = kcu.CONSTRAINT_NAME
          AND tc.TABLE_SCHEMA = kcu.TABLE_SCHEMA
          AND tc.TABLE_NAME = kcu.TABLE_NAME
        WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
      ) AS pk
        ON c.TABLE_SCHEMA = pk.TABLE_SCHEMA
        AND c.TABLE_NAME = pk.TABLE_NAME
        AND c.COLUMN_NAME = pk.COLUMN_NAME
      WHERE c.TABLE_SCHEMA = @schema
        AND c.TABLE_NAME = @table
      ORDER BY c.ORDINAL_POSITION
    `;

    return executeWithQueryLog(
      {
        provider: 'mssql',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'describeTable',
        query,
        params: { schema, table },
        getResultCount: (rows) => rows.length,
      },
      async () => {
        const pool = await this.getPool();
        const request = pool.request();
        request.input('schema', sql.NVarChar(128), schema);
        request.input('table', sql.NVarChar(128), table);

        const result = await request.query<ColumnInfoRow>(query);
        return result.recordset;
      },
    );
  }

  async runSelectQuery(rawQuery: string): Promise<SelectQueryResult> {
    const validatedQuery = validateReadOnlySqlQuery(rawQuery);

    return executeWithQueryLog(
      {
        provider: 'mssql',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'runSelectQuery',
        query: validatedQuery,
        getResultCount: (res) => res.rowCount,
      },
      async () => {
        const pool = await this.getPool();

        const batch = `
          BEGIN TRY
            SET ROWCOUNT ${MAX_SELECT_ROWS};
            ${validatedQuery};
            SET ROWCOUNT 0;
          END TRY
          BEGIN CATCH
            SET ROWCOUNT 0;
            THROW;
          END CATCH;
        `;

        const result = await pool.request().query<Record<string, unknown>>(batch);
        const rows = result.recordset ?? [];

        return {
          rowCount: rows.length,
          maxRowsLimit: MAX_SELECT_ROWS,
          truncated: rows.length >= MAX_SELECT_ROWS,
          rows,
        };
      },
    );
  }
}
