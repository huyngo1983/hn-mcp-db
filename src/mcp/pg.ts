import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { PgValidationError, type PostgresClient } from '../db/pg.js';
import { readThroughCache, type RedisCoordinator } from '../lib/redis.js';
import {
  databaseIdInputSchema,
  logMcpToolCall,
  resolveProviderClient,
} from './context.js';

export function registerPgTools(
  server: McpServer,
  pgClients: Map<string, PostgresClient>,
  redis?: RedisCoordinator,
): void {
  // Tool 1: pg_list_tables
  server.registerTool(
    'pg_list_tables',
    {
      title: 'List PostgreSQL Tables',
      description:
        'List available PostgreSQL tables and views (table_schema, table_name, table_type) from information_schema.tables.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        schema: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe('Optional schema name filter (e.g. "public").'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ databaseId, schema }) => {
      const resolved = resolveProviderClient('pg', pgClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('pg', 'list_tables', { databaseId: resolved.databaseId, schema });
      try {
        const tables = await readThroughCache(
          redis,
          resolved.databaseId,
          `list_tables:${schema ?? '*'}`,
          () => resolved.client.listTables(schema),
        );

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  databaseId: resolved.databaseId,
                  count: tables.length,
                  tables,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to list PostgreSQL tables: ${message}` }],
        };
      }
    },
  );

  // Tool 2: pg_describe_table
  server.registerTool(
    'pg_describe_table',
    {
      title: 'Describe PostgreSQL Table',
      description:
        'Return column definitions (name, data type, length, nullability, default, primary key) for a specified PostgreSQL table.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        schema: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .default('public')
          .describe('Table schema name (defaults to "public").'),
        table: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .describe('Table or view name to describe.'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ databaseId, schema, table }) => {
      const resolved = resolveProviderClient('pg', pgClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('pg', 'describe_table', { databaseId: resolved.databaseId, schema, table });
      if (!resolved.client.isTableAllowed(schema, table)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Access denied: table "${schema}.${table}" is not in allowedTables.`,
            },
          ],
        };
      }

      try {
        const columns = await readThroughCache(
          redis,
          resolved.databaseId,
          `describe_table:${schema.toLowerCase()}.${table.toLowerCase()}`,
          () => resolved.client.describeTable(schema, table),
          (rows) => rows.length > 0,
        );

        if (columns.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Table "${schema}.${table}" was not found or has no visible columns.`,
              },
            ],
          };
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  databaseId: resolved.databaseId,
                  schema,
                  table,
                  columnCount: columns.length,
                  columns,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to describe PostgreSQL table: ${message}` }],
        };
      }
    },
  );

  // Tool 3: pg_run_select_query
  server.registerTool(
    'pg_run_select_query',
    {
      title: 'Run Read-Only PostgreSQL SELECT Query',
      description:
        'Execute a read-only PostgreSQL SELECT or WITH (CTE) query inside a READ ONLY transaction. Semicolons and write/DDL keywords are blocked. Automatically capped at 100 rows.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        query: z
          .string()
          .trim()
          .min(1)
          .max(10_000)
          .describe('Read-only PostgreSQL query starting with SELECT or WITH (no semicolons).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ databaseId, query }) => {
      const resolved = resolveProviderClient('pg', pgClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('pg', 'run_select_query', { databaseId: resolved.databaseId, query });
      try {
        const result = await resolved.client.runSelectQuery(query);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...result }, null, 2),
            },
          ],
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const prefix =
          error instanceof PgValidationError ? 'Query rejected' : 'Query execution failed';
        return {
          isError: true,
          content: [{ type: 'text', text: `${prefix}: ${message}` }],
        };
      }
    },
  );
}
