---
name: hn-mongo
description: Query MongoDB collections and documents via the hn-mcp-db MCP server. Use when the user invokes /hn-mongo or asks to inspect MongoDB data.
---

# MongoDB MCP Usage Guide (`hn-mcp-db`)

When this skill is triggered, follow these steps:

1. **Use only `list_databases` and `mongo_*` tools on the `hn-mcp-db` MCP server** — never fall back to tools with any other prefix (if no `mongo_*` tools are available, stop and inform the user). Do not infer collection or field structures from local source code without checking the actual database first.
2. **Strict read-only enforcement:**
   - **Never** attempt write operations or write aggregation stages (`$out`, `$merge`) or server-side JavaScript operators (`$where`, `$function`, `$accumulator`).
   - If the user asks to insert, update, or delete documents, refuse the execution and explain that this skill is strictly read-only.
3. **Tool execution order:**
   - Call `list_databases` (with `provider: "mongo"`) if the target `databaseId` is unknown or when multiple MongoDB databases are configured, and pass `databaseId` on subsequent `mongo_*` calls.
   - Call `mongo_list_collections` if the collection name is not yet known.
   - Call `mongo_describe_collection` (and `mongo_list_indexes` when needed for performance/filtering) before querying so field names and types are accurate.
   - Choose the narrowest read tool for the task:
     - `mongo_count_documents` for counts.
     - `mongo_distinct` for unique field values (capped at 100 values).
     - `mongo_find` for filtered lookups with `projection`, `sort`, and `limit` (capped at 100 documents).
     - `mongo_aggregate` for grouping, joins (`$lookup`), or multi-stage analytics (capped at 100 documents; no `$out` / `$merge`).
4. Present results concisely as a Markdown table or compact summary (mention if results were truncated at 100 documents). Only show the executed filter/pipeline JSON when the user explicitly asks for it.
