import { Pool, type PoolConfig } from 'pg';
import { executeWithQueryLog } from './logger.js';
import { isTableAllowed } from './sql.js';

export type PgConfig =
  | {
      databaseId?: string;
      mode: 'connectionString';
      connectionString: string;
      ssl: boolean;
      rejectUnauthorized: boolean;
      allowedTables: Set<string>;
    }
  | {
      databaseId?: string;
      mode: 'params';
      host: string;
      port: number;
      user: string;
      password: string;
      database: string;
      ssl: boolean;
      rejectUnauthorized: boolean;
      allowedTables: Set<string>;
    };

export interface PgTableInfoRow {
  table_schema: string;
  table_name: string;
  table_type: string;
}

export interface PgColumnInfoRow {
  column_name: string;
  data_type: string;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  numeric_scale: number | null;
  is_nullable: string;
  column_default: string | null;
  is_primary_key: boolean;
}

export interface PgSelectQueryResult {
  rowCount: number;
  maxRowsLimit: number;
  truncated: boolean;
  rows: Record<string, unknown>[];
}

export class PgValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PgValidationError';
  }
}

export const MAX_PG_ROWS = 100;
export const PG_QUERY_TIMEOUT_MS = 15_000;

const FORBIDDEN_PG_KEYWORDS = [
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
  'COPY',
  'CALL',
  'DO',
  'VACUUM',
  'REINDEX',
  'LOCK',
] as const;

const FORBIDDEN_PG_PATTERN = new RegExp(`\\b(${FORBIDDEN_PG_KEYWORDS.join('|')})\\b`, 'i');

export function validateReadOnlyPgQuery(rawQuery: string): string {
  const trimmed = rawQuery.trim();
  if (!trimmed) {
    throw new PgValidationError('SQL query cannot be empty.');
  }

  if (trimmed.includes(';')) {
    throw new PgValidationError(
      'Semicolons (;) are not allowed. Submit a single read-only SELECT or WITH statement.',
    );
  }

  if (trimmed.includes('--') || trimmed.includes('/*') || trimmed.includes('*/')) {
    throw new PgValidationError(
      'SQL comments (-- or /* */) are not allowed for security reasons.',
    );
  }

  if (!/^(SELECT|WITH)\b/i.test(trimmed)) {
    throw new PgValidationError(
      'Only read-only queries starting with SELECT or WITH are allowed.',
    );
  }

  const forbiddenMatch = trimmed.match(FORBIDDEN_PG_PATTERN);
  if (forbiddenMatch) {
    throw new PgValidationError(
      `Forbidden SQL keyword detected: "${forbiddenMatch[1].toUpperCase()}". Only read-only SELECT queries are permitted.`,
    );
  }

  return trimmed;
}

function formatPgTargetFromUri(connectionString: string): string {
  try {
    const parsed = new URL(connectionString);
    const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')) || '(default)';
    const port = parsed.port || '5432';
    return `${parsed.hostname}:${port}/${dbName} (via connectionString)`;
  } catch {
    return '(via connectionString)';
  }
}

export class PostgresClient {
  readonly databaseId: string;
  private readonly pool: Pool;
  private readonly allowedTables: Set<string>;
  private readonly targetDescription: string;
  private connectPromise: Promise<void> | null = null;
  private isConnected = false;

  constructor(pgConfig: PgConfig) {
    this.databaseId = pgConfig.databaseId ?? 'pg-default';
    this.allowedTables = pgConfig.allowedTables;

    const sslOption = pgConfig.ssl
      ? { rejectUnauthorized: pgConfig.rejectUnauthorized }
      : undefined;

    let poolConfig: PoolConfig;
    if (pgConfig.mode === 'connectionString') {
      if (!/^postgres(ql)?:\/\//i.test(pgConfig.connectionString.trim())) {
        throw new Error(
          'Invalid PostgreSQL connectionString: must start with "postgres://" or "postgresql://".',
        );
      }
      this.targetDescription = formatPgTargetFromUri(pgConfig.connectionString);
      poolConfig = {
        connectionString: pgConfig.connectionString,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        ...(sslOption ? { ssl: sslOption } : {}),
      };
    } else {
      this.targetDescription = `${pgConfig.host}:${pgConfig.port}/${pgConfig.database}`;
      poolConfig = {
        host: pgConfig.host,
        port: pgConfig.port,
        user: pgConfig.user,
        password: pgConfig.password,
        database: pgConfig.database,
        max: 10,
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        ...(sslOption ? { ssl: sslOption } : {}),
      };
    }

    this.pool = new Pool(poolConfig);
    this.pool.on('error', (err) => {
      console.error(`[PG Pool Error][${this.databaseId}]`, err);
      this.isConnected = false;
    });
  }

  get connected(): boolean {
    return this.isConnected;
  }

  get target(): string {
    return this.targetDescription;
  }

  async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }
    if (!this.connectPromise) {
      this.connectPromise = (async () => {
        const client = await this.pool.connect();
        try {
          await client.query('SELECT 1');
          this.isConnected = true;
        } finally {
          client.release();
        }
      })().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  async close(): Promise<void> {
    this.isConnected = false;
    await this.pool.end();
  }

  isTableAllowed(schema: string, table: string): boolean {
    return isTableAllowed(schema, table, this.allowedTables);
  }

  async listTables(schema?: string): Promise<PgTableInfoRow[]> {
    const params: unknown[] = [];
    let query = `
      SELECT table_schema, table_name, table_type
      FROM information_schema.tables
      WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
    `;

    if (schema) {
      params.push(schema);
      query += ` AND table_schema = $1`;
    }

    query += ' ORDER BY table_schema, table_name';

    return executeWithQueryLog(
      {
        provider: 'pg',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'listTables',
        query,
        ...(schema ? { params: { schema } } : {}),
        getResultCount: (rows) => rows.length,
      },
      async () => {
        await this.connect();
        const result = await this.pool.query<PgTableInfoRow>(query, params);
        return result.rows.filter((row) =>
          this.isTableAllowed(row.table_schema, row.table_name),
        );
      },
    );
  }

  async describeTable(schema: string, table: string): Promise<PgColumnInfoRow[]> {
    const query = `
      SELECT
        c.column_name,
        c.data_type,
        c.character_maximum_length,
        c.numeric_precision,
        c.numeric_scale,
        c.is_nullable,
        c.column_default,
        (pk.column_name IS NOT NULL) AS is_primary_key
      FROM information_schema.columns AS c
      LEFT JOIN (
        SELECT
          kcu.table_schema,
          kcu.table_name,
          kcu.column_name
        FROM information_schema.table_constraints AS tc
        INNER JOIN information_schema.key_column_usage AS kcu
          ON tc.constraint_name = kcu.constraint_name
          AND tc.table_schema = kcu.table_schema
          AND tc.table_name = kcu.table_name
        WHERE tc.constraint_type = 'PRIMARY KEY'
      ) AS pk
        ON c.table_schema = pk.table_schema
        AND c.table_name = pk.table_name
        AND c.column_name = pk.column_name
      WHERE c.table_schema = $1
        AND c.table_name = $2
      ORDER BY c.ordinal_position
    `;

    return executeWithQueryLog(
      {
        provider: 'pg',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'describeTable',
        query,
        params: { schema, table },
        getResultCount: (rows) => rows.length,
      },
      async () => {
        await this.connect();
        const result = await this.pool.query<PgColumnInfoRow>(query, [schema, table]);
        return result.rows;
      },
    );
  }

  async runSelectQuery(rawQuery: string): Promise<PgSelectQueryResult> {
    const validatedQuery = validateReadOnlyPgQuery(rawQuery);

    return executeWithQueryLog(
      {
        provider: 'pg',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'runSelectQuery',
        query: validatedQuery,
        getResultCount: (res) => res.rowCount,
      },
      async () => {
        await this.connect();

        const client = await this.pool.connect();
        try {
          await client.query('BEGIN READ ONLY');
          await client.query(`SET LOCAL statement_timeout = ${PG_QUERY_TIMEOUT_MS}`);
          const result = await client.query<Record<string, unknown>>(
            `SELECT * FROM (${validatedQuery}) AS _mcp_query LIMIT ${MAX_PG_ROWS}`,
          );
          await client.query('COMMIT');

          const rows = result.rows ?? [];
          return {
            rowCount: rows.length,
            maxRowsLimit: MAX_PG_ROWS,
            truncated: rows.length >= MAX_PG_ROWS,
            rows,
          };
        } catch (err) {
          await client.query('ROLLBACK').catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      },
    );
  }
}
