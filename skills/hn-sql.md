---
name: hn-sql
description: Query SQL Server schema and data via the hn-mcp-db MCP server. Use when the user invokes /hn-sql or asks to inspect SQL Server data.
---

# SQL Server MCP Usage Guide (`hn-mcp-db`)

When this skill is triggered, follow these steps:

1. **Use only `list_databases` and `mssql_*` tools on the `hn-mcp-db` MCP server** — never fall back to tools with any other prefix (if no `mssql_*` tools are available, stop and inform the user). Do not infer the schema from local source code without checking the actual database first.
2. **Strict read-only enforcement:**
   - **Never** execute `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `EXEC`, or any data-modifying or schema-modifying statements.
   - If the user asks to modify or delete data, refuse the execution and explain that this skill is strictly read-only.
3. **Tool execution order:**
   - Call `list_databases` (with `provider: "mssql"`) if the target `databaseId` is unknown or when multiple SQL Server databases are configured, and pass `databaseId` on subsequent `mssql_*` calls.
   - Call `mssql_list_tables` if the table name is not yet known.
   - Call `mssql_describe_table` before writing a query to avoid incorrect column names.
   - Call `mssql_run_select_query` with valid **T-SQL** (`SELECT` / `WITH` only, use `TOP (N)` instead of `LIMIT`, **no semicolons `;`**; results are capped at 100 rows).
4. Present results concisely as a Markdown table (mention if results were truncated at 100 rows). Only show the executed SQL query when the user explicitly asks for it.
