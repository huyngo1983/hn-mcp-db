import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SqlValidationError, type SqlServerClient } from '../db/sql.js';
import { readThroughCache, type RedisCoordinator } from '../lib/redis.js';
import { logMcpToolCall } from './context.js';

export function registerMssqlTools(
  server: McpServer,
  sqlClient: SqlServerClient,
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
    async ({ schema }) => {
      logMcpToolCall('mssql', 'list_tables', { schema });
      try {
        const tables = await readThroughCache(
          redis,
          'mssql',
          `list_tables:${schema ?? '*'}`,
          () => sqlClient.listTables(schema),
        );

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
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
    async ({ schema, table }) => {
      logMcpToolCall('mssql', 'describe_table', { schema, table });
      if (!sqlClient.isTableAllowed(schema, table)) {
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
          'mssql',
          `describe_table:${schema.toLowerCase()}.${table.toLowerCase()}`,
          () => sqlClient.describeTable(schema, table),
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
    async ({ query }) => {
      logMcpToolCall('mssql', 'run_select_query', { query });
      try {
        const result = await sqlClient.runSelectQuery(query);

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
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
