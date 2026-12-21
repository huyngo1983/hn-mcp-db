# Database MCP Server (SQL Server + MongoDB + PostgreSQL | Express + TypeScript + Self-Hosted OAuth 2.1 PKCE)

A read-only, multi-database MCP Server (**Microsoft SQL Server**, **MongoDB**, and **PostgreSQL**) built with Node.js 22+ & TypeScript (ESM, strict mode). It uses **Streamable HTTP** in **Stateless** mode (`/mcp`) with built-in self-hosted **OAuth 2.1 + PKCE** to connect directly to **Gemini Web App (`gemini.google.com`)**, **Antigravity**, **Cursor**, **VS Code**, and **Claude**.

## Key Features

- **Multiple Named Databases per Provider (`data/databases.json` v2)**: Configure any number of `mssql`, `mongo`, and `pg` connections (e.g. `pg-sales`, `mssql-erp`, `mongo-events`) with automatic v1→v2 migration (`data/databases.v1.backup.json`), live hot-reload, and connection testing from `/admin`.
- **Database Discovery (`list_databases`) & Optional `databaseId` Parameter**:
  - `list_databases`: Lists the database connections accessible to the caller (`id`, `name`, `provider`, `description`), optionally filtered by `provider`.
  - Every provider tool accepts an optional `databaseId` parameter (auto-selected when the caller has access to a single database for that provider).
- **3 Read-Only MCP Tools for SQL Server (`mssql_*`)**:
  - `mssql_list_tables`: Lists `TABLE_SCHEMA`, `TABLE_NAME`, `TABLE_TYPE` from `INFORMATION_SCHEMA.TABLES` (supports table filtering via `allowedTables` in `data/databases.json`).
  - `mssql_describe_table`: Returns column definitions (`DATA_TYPE`, length, `IS_NULLABLE`, `IS_PRIMARY_KEY`).
  - `mssql_run_select_query`: Allows only `SELECT` / `WITH` queries; blocks `;`, SQL comments (`--`, `/* */`), and all write/DDL keywords; automatically caps results at **100 rows** using `SET ROWCOUNT 100` and resets `SET ROWCOUNT 0`.
- **7 Read-Only MCP Tools for MongoDB (`mongo_*`)**:
  - `mongo_list_collections`: Lists collections and views in the database (supports filtering via `allowedCollections` in `data/databases.json`).
  - `mongo_describe_collection`: Infers schema (fields, data types, presence percentage) by sampling up to 100 documents, plus `estimatedDocumentCount` and index definitions.
  - `mongo_find`: Executes `find()` queries with `filter`, `projection`, `sort`, `skip`, and `limit` (capped at 100 documents); blocks `$where`, `$function`, and `$accumulator`.
  - `mongo_aggregate`: Runs read-only aggregation pipelines; blocks `$out`, `$merge`, and JS operators (`$where`, `$function`, `$accumulator`) at any nesting level; automatically caps results at 100 documents.
  - `mongo_count_documents`: Counts documents matching an optional filter.
  - `mongo_distinct`: Returns distinct values for a specified field (capped at 100 values).
  - `mongo_list_indexes`: Lists all indexes on a collection.
- **3 Read-Only MCP Tools for PostgreSQL (`pg_*`)**:
  - `pg_list_tables`: Lists `table_schema`, `table_name`, `table_type` from `information_schema.tables` (supports table filtering via `allowedTables` in `data/databases.json`).
  - `pg_describe_table`: Returns column definitions (`data_type`, length, `is_nullable`, `column_default`, `is_primary_key`).
  - `pg_run_select_query`: Allows only `SELECT` / `WITH` queries inside a `BEGIN READ ONLY` transaction with `statement_timeout = 15000`; blocks `;`, SQL comments (`--`, `/* */`), and write/DDL keywords; caps results at **100 rows**.
- **Dual Authentication & Extended Permissions via `data/accounts.json`**:
  - **Self-hosted OAuth 2.1 + PKCE (`S256`)** for Gemini Web App and AI clients supporting MCP Authorization (per-client `approvalPassword`, optional `clientSecret`, and `HMAC-SHA256` tokens).
  - **API Keys (`apiKeys[]`)** verified with `crypto.timingSafeEqual` (convenient for Antigravity, Cursor, VS Code, and `curl` testing), supporting enable/disable and optional expiration.
  - **Per-Account `allowedDatabases` & `allowedIps`**: Scope each API Key or OAuth Client to specific database IDs (`[]` = all) and IPv4/IPv6/CIDR allowlists (`[]` = any IP, enforced on `/mcp` and `/oauth/token`).
- **Modular Admin Management UI (`/admin` in `public/admin/`)**: Native ES Modules dark-theme UI with strict CSP (`script-src 'self'; style-src 'self'`), authenticated via `ADMIN_PASSWORD` in `.env` for managing `data/accounts.json`, `data/databases.json` (full CRUD + Test Connection), and daily JSON query logs (`data/logs/logs-YYYY-MM-DD.json`).

## Directory Structure

```text
data/
├── accounts.example.json    # Tracked template for data/accounts.json
├── accounts.json            # Git-ignored runtime API keys & OAuth clients
├── databases.example.json   # Tracked template for data/databases.json (v2)
├── databases.json           # Git-ignored runtime database connections (v2)
├── oauthApprovedPage.html   # External HTML template for /oauth/authorize
├── landingPage.html         # External HTML template for GET /
└── notFoundPage.html        # External HTML template for 404 Not Found

public/admin/                # Modular ES Modules Admin UI (strict CSP, zero build step)
├── index.html
├── styles.css
└── js/                      # state.js, api.js, accounts.js, databases.js, logs.js, main.js

src/
├── index.ts                 # Express entry point, CORS, /health, Redis subscriptions & shutdown
├── admin.ts                 # /admin Management UI static assets & CRUD API routes
├── oauth.ts                 # Self-hosted OAuth 2.1 + PKCE (using data/oauthApprovedPage.html)
├── lib/
│   ├── config.ts            # Env validation (Server, OAuth, AdminConfig, Redis, provider/DB filters)
│   ├── accounts.ts          # Zod-validated AccountStore (data/accounts.json) with atomic writes & reload
│   ├── crypto.ts            # Cryptographic & token helpers (scrypt, timingSafeEqual, HS256 JWT, SHA-256)
│   ├── ipFilter.ts          # IPv4/IPv6 & CIDR allowlist matcher (node:net BlockList)
│   ├── auditLogs.ts         # Daily JSON query log store (data/logs/logs-YYYY-MM-DD.json) & CSV export
│   ├── redis.ts             # Optional RedisCoordinator (Pub/Sub reload, DB heartbeats, cache)
│   └── utils.ts             # Shared HTML/template, atomic JSON I/O, Zod & HTTP helpers
├── db/
│   ├── index.ts             # Zod-validated DatabaseManager (v2 multi-DB + v1->v2 auto-migration)
│   ├── logger.ts            # executeWithQueryLog wrapper + query log sink
│   ├── sql.ts               # SQL Server connection pool & read-only client
│   ├── mongo.ts             # MongoDB connection pool & read-only client
│   └── pg.ts                # PostgreSQL connection pool & read-only client
└── mcp/
    ├── index.ts             # /mcp routes, Bearer/OAuth/IP middleware, list_databases & McpServer factory
    ├── context.ts           # AsyncLocalStorage request context, databaseId resolution & audit logging
    ├── mssql.ts             # Registers mssql_* tools
    ├── mongodb.ts           # Registers mongo_* tools
    └── pg.ts                # Registers pg_* tools

deploy-vps-guide.md          # Step-by-step VPS deployment guide (Docker + NPM)
```

---

## 1. Environment & JSON Configuration (`.env` + `data/accounts.json` + `data/databases.json`)

Copy the templates and update with your actual values:

```bash
cp .env.example .env
cp data/accounts.example.json data/accounts.json
cp data/databases.example.json data/databases.json
```

> **Important:** The server fails fast on startup if `data/accounts.json`, `data/databases.json`, `data/oauthApprovedPage.html`, or `public/admin/index.html` (when `/admin` is enabled) is missing or invalid.

Generate random secrets for `OAUTH_TOKEN_SECRET` and API keys / client secrets:

```bash
openssl rand -hex 32
```

Key environment variables in `.env`:

| Variable | Required | Description |
| --- | --- | --- |
| `HOST` | No | Default: `0.0.0.0` |
| `PORT` | No | Default: `3100` |
| `PUBLIC_URL` | **Yes** | Public HTTPS domain of your VPS, **without a trailing `/`** (e.g., `https://mcp.example.com`) |
| `CORS_ALLOWED_ORIGINS` | No | Comma-separated extra CORS origins (`https://gemini.google.com` is always allowed) |
| `OAUTH_TOKEN_SECRET` | **Yes** | HMAC-SHA256 secret (minimum 32 characters) for signing OAuth tokens and Admin session cookies |
| `ADMIN_UI_ENABLED` | No | Enable or disable `/admin` Management UI (default: `true`) |
| `ADMIN_PASSWORD` | When `ADMIN_UI_ENABLED=true` | Password required to sign in to the `/admin` Management UI |
| `MCP_ENABLED` | No | Set `false` on an admin-only container to disable `/mcp` and `/oauth/*` routes (default: `true`) |
| `MCP_ALLOWED_PROVIDERS` | No | Comma-separated provider force-flag (`mssql`, `mongo`, `pg`, or `none`). Leave unset to use `data/databases.json` directly |
| `MCP_ALLOWED_DATABASES` | No | Optional comma-separated allowlist of database `id`s this container is allowed to load (or `none`) |
| `REDIS_URL` | No | Optional Redis URL for multi-container Pub/Sub reload, live DB heartbeats, shared OAuth codes, and metadata cache |
| `REDIS_PREFIX` | No | Redis key/channel prefix (default: `hn-mcp-db`) |
| `REDIS_CACHE_TTL_SECONDS` | No | Metadata cache TTL in seconds (`0` disables cache, default: `60`) |

### Accounts File (`data/accounts.json`)

API keys and OAuth clients are stored in `data/accounts.json` (git-ignored):

- **`apiKeys[]`**: `{ id, name, key, enabled, expiresAt, allowedDatabases, allowedIps }`
- **`oauthClients[]`**: `{ clientId, clientSecret, name, approvalPassword, enabled, redirectUris, scopes, accessTokenTtlSeconds, refreshTokenTtlSeconds, tokenVersion, tokensRevokedAt, allowedDatabases, allowedIps, logs }` (`0` = never expires; increment `tokenVersion` via **Revoke Tokens** in `/admin` to invalidate active tokens)
  - Leave `clientSecret: null` for public PKCE clients, or set a string for confidential clients.
  - Each OAuth client has its own `approvalPassword` entered on `/oauth/authorize` (`data/oauthApprovedPage.html`).
  - Leave `allowedDatabases: []` to allow all enabled databases, or list specific connection IDs.
  - Leave `allowedIps: []` to allow any IP, or specify IPv4/IPv6 addresses/CIDRs (enforced on `/mcp` and `/oauth/token`).
  - You can manage all accounts and database configs live (without restarting the server) at `http://127.0.0.1:3100/admin` (or `https://mcp.example.com/admin`).

### Databases File (`data/databases.json` v2)

SQL Server, MongoDB, and PostgreSQL connections are stored in `data/databases.json` as `{ "version": 2, "connections": [...] }` (existing v1 files are automatically backed up to `data/databases.v1.backup.json` and migrated on startup):

- **Common fields**: `{ id, name, description, provider: "mssql" | "mongo" | "pg", enabled, ... }`
- **`mssql`**: `{ mode: "connectionString" | "params", connectionString, host, port, user, password, database, encrypt, trustServerCertificate, allowedTables }`
- **`mongo`**: `{ mode: "uri" | "params", uri, host, port, user, password, database, authSource, allowedCollections }`
- **`pg`**: `{ mode: "connectionString" | "params", connectionString, host, port, user, password, database, ssl, rejectUnauthorized, allowedTables }`
- Use the **Databases** tab in `/admin` (`POST /admin/api/databases`, `PUT /admin/api/databases/:id`, `POST /admin/api/databases/:id/test`, `DELETE /admin/api/databases/:id`) to test connections and save changes with instant pool hot-reload.

---

## 2. Local Development

```bash
npm install
npm run typecheck
npm run dev
```

Build and run in production using Node.js or PM2:

```bash
npm run build
npm start

# Or with PM2 on a VPS:
pm2 start dist/index.js --name hn-mcp-db
pm2 save
```

---

## 3. Deploying to a VPS with Docker + Nginx Proxy Manager (NPM)

`docker-compose.yml` uses `expose: ["3100"]` (no host port bound), attaches to your external NPM Docker network (`NPM_NETWORK`, default `proxy`), mounts `./data:/app/data`, and includes `host.docker.internal` to reach databases running on the VPS host.

1. Fix `./data` ownership for the container's `node` user (`UID 1000`):
   ```bash
   sudo chown -R 1000:1000 ./data
   ```
2. Build & start the container:
   ```bash
   docker compose up -d --build
   docker compose logs -f
   ```
3. Follow [`deploy-vps-guide.md`](./deploy-vps-guide.md) to configure the NPM Proxy Host (`http://hn-mcp-db:3100`), SSL, and the `location /mcp` `proxy_buffering off;` rule.
4. For **4-container split mode** (`mcp-admin`, `mcp-mssql`, `mcp-mongo`, `mcp-pg`) synced with Redis, use [`docker-compose.multi.yml`](./docker-compose.multi.yml) (documented in [`deploy-vps-guide.md`](./deploy-vps-guide.md#8-multi-container-split-mode-4-containers--redis)).

> If you use host-level Nginx + Certbot instead of NPM, see [`nginx.conf.example`](./nginx.conf.example) and map `127.0.0.1:3100:3100` in `docker-compose.yml`.

---

## 4. Connecting to Gemini Web App & MCP Clients

### Gemini Web App (`https://gemini.google.com`)

1. Ensure the server is reachable over HTTPS (e.g., `https://mcp.example.com`) and `PUBLIC_URL=https://mcp.example.com` is set in `.env`.
2. In Gemini Web App, add a new MCP Server with the URL:
   ```text
   https://mcp.example.com/mcp
   ```
3. In Gemini Web App / MCP client, configure the OAuth `client_id` (and `client_secret` if set) from `data/accounts.json` (`oauthClients[]`). The client will discover `/.well-known/oauth-protected-resource` -> `/.well-known/oauth-authorization-server` and open `/oauth/authorize`.
4. Enter that client's `approvalPassword` and click **Approve Access** to complete the OAuth 2.1 + PKCE flow.

### Antigravity / Cursor / VS Code / Claude (using an API Key from `data/accounts.json`)

Configure the Streamable HTTP MCP client with an `Authorization` header (note: Antigravity uses `"serverUrl"`):

```json
{
  "mcpServers": {
    "sql-server": {
      "url": "https://mcp.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_API_KEY_FROM_ACCOUNTS_JSON"
      }
    }
  }
}
```

---

## 5. Testing with `test.http` or `curl`

### Option 1: Using `test.http` (Recommended in VS Code / Cursor / JetBrains)

Open [`test.http`](./test.http) (install the **REST Client** extension in VS Code/Cursor if not already installed):

- `@baseUrl` defaults to `http://127.0.0.1:3100` (change to your HTTPS domain when testing a VPS).
- Set `@apiKey` to an enabled `apiKeys[].key` from `data/accounts.json`.
- Click **Send Request** on any block to test `/health`, `/.well-known/*`, `/admin/*`, `401`/`405`, `initialize`, `tools/list`, `mssql_*` tools, `mongo_*` tools, and security rejections for write/DDL operations.

### Option 2: Using `curl`

Replace `BASE_URL` (e.g., `http://127.0.0.1:3100` or `https://mcp.example.com`) and `MCP_API_KEY` with an enabled key from `data/accounts.json`.

### 5.1. Check OAuth metadata (`/.well-known/*`)

```bash
BASE_URL="http://127.0.0.1:3100"

curl -sS "$BASE_URL/.well-known/oauth-protected-resource" | jq .
curl -sS "$BASE_URL/.well-known/oauth-protected-resource/mcp" | jq .
curl -sS "$BASE_URL/.well-known/oauth-authorization-server" | jq .
```

### 5.2. Check `/mcp` without a token (must return `401` with `WWW-Authenticate`)

```bash
curl -i -X POST "$BASE_URL/mcp" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Expected response includes HTTP `401 Unauthorized` and:
```http
WWW-Authenticate: Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource"
```

### 5.3. Check `GET /mcp` and `DELETE /mcp` (must return `405` JSON-RPC)

```bash
curl -i -X GET "$BASE_URL/mcp"
curl -i -X DELETE "$BASE_URL/mcp"
```

### 5.4. Call `tools/list` and `mssql_list_tables` using an API key

```bash
BASE_URL="http://127.0.0.1:3100"
API_KEY="your_api_key_from_accounts_json"

# 1) List all registered tools
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 1,
    "method": "tools/list",
    "params": {}
  }'

# 2) Call mssql_list_tables (or mongo_list_collections if mongo is enabled)
curl -sS -X POST "$BASE_URL/mcp" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{
    "jsonrpc": "2.0",
    "id": 2,
    "method": "tools/call",
    "params": {
      "name": "mssql_list_tables",
      "arguments": {}
    }
  }'
```

> Note: Per the MCP Streamable HTTP specification, the `Accept: application/json, text/event-stream` header is required when sending requests to `POST /mcp`.
