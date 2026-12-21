---
name: hn-pg
description: Query PostgreSQL schema and data via the hn-mcp-db MCP server. Use when the user invokes /hn-pg or asks to inspect PostgreSQL data.
---

# PostgreSQL MCP Usage Guide (`hn-mcp-db`)

When this skill is triggered, follow these steps:

1. **Use only `list_databases` and `pg_*` tools on the `hn-mcp-db` MCP server** — never fall back to tools with any other prefix (if no `pg_*` tools are available, stop and inform the user). Do not infer the schema from local source code without checking the actual database first.
2. **Strict read-only enforcement:**
   - **Never** execute `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `DROP`, `ALTER`, `TRUNCATE`, `CREATE`, `COPY`, `CALL`, or any data-modifying or schema-modifying statements.
   - If the user asks to modify or delete data, refuse the execution and explain that this skill is strictly read-only.
3. **Tool execution order:**
   - Call `list_databases` (with `provider: "pg"`) if the target `databaseId` is unknown or when multiple PostgreSQL databases are configured, and pass `databaseId` on subsequent `pg_*` calls.
   - Call `pg_list_tables` if the table name is not yet known.
   - Call `pg_describe_table` before writing a query to avoid incorrect column names or case-sensitive identifier mismatches (quote mixed-case identifiers in double quotes when needed).
   - Call `pg_run_select_query` with valid **PostgreSQL SQL** (`SELECT` / `WITH` only, use `LIMIT N`, **no semicolons `;`**; runs in a `READ ONLY` transaction and results are capped at 100 rows).
4. Present results concisely as a Markdown table (mention if results were truncated at 100 rows). Only show the executed SQL query when the user explicitly asks for it.
