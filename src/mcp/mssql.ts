import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SqlValidationError, type SqlServerClient } from '../db/sql.js';
import { readThroughCache, type RedisCoordinator } from '../lib/redis.js';
import {
  databaseIdInputSchema,
  logMcpToolCall,
  resolveProviderClient,
} from './context.js';

export function registerMssqlTools(
  server: McpServer,
  sqlClients: Map<string, SqlServerClient>,
  redis?: RedisCoordinator,
): void {
  // Tool 1: mssql_list_tables
  server.registerTool(
    'mssql_list_tables',
    {
      title: 'List SQL Server Tables',
      description:
        'List available SQL Server tables and views (TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE) from INFORMATION_SCHEMA.TABLES.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        schema: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .optional()
          .describe('Optional schema name filter (e.g. "dbo").'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ databaseId, schema }) => {
      const resolved = resolveProviderClient('mssql', sqlClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('mssql', 'list_tables', { databaseId: resolved.databaseId, schema });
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
          content: [{ type: 'text', text: `Failed to list SQL Server tables: ${message}` }],
        };
      }
    },
  );

  // Tool 2: mssql_describe_table
  server.registerTool(
    'mssql_describe_table',
    {
      title: 'Describe SQL Server Table',
      description:
        'Return column definitions (name, data type, length, nullability, primary key) for a specified SQL Server table.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        schema: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .default('dbo')
          .describe('Table schema name (defaults to "dbo").'),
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
      const resolved = resolveProviderClient('mssql', sqlClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('mssql', 'describe_table', { databaseId: resolved.databaseId, schema, table });
      if (!resolved.client.isTableAllowed(schema, table)) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Access denied: table "${schema}.${table}" is not in ALLOWED_TABLES.`,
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
          content: [{ type: 'text', text: `Failed to describe SQL Server table: ${message}` }],
        };
      }
    },
  );

  // Tool 3: mssql_run_select_query
  server.registerTool(
    'mssql_run_select_query',
    {
      title: 'Run Read-Only SQL Server SELECT Query',
      description:
        'Execute a read-only SQL Server SELECT or WITH (CTE) query. Semicolons and write/DDL keywords are blocked. Automatically capped at 100 rows.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        query: z
          .string()
          .trim()
          .min(1)
          .max(10_000)
          .describe('Read-only T-SQL query starting with SELECT or WITH (no semicolons).'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ databaseId, query }) => {
      const resolved = resolveProviderClient('mssql', sqlClients, databaseId);
      if ('error' in resolved) {
        return {
          isError: true,
          content: [{ type: 'text', text: resolved.error }],
        };
      }

      logMcpToolCall('mssql', 'run_select_query', { databaseId: resolved.databaseId, query });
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
          error instanceof SqlValidationError ? 'Query rejected' : 'Query execution failed';
        return {
          isError: true,
          content: [{ type: 'text', text: `${prefix}: ${message}` }],
        };
      }
    },
  );
}
