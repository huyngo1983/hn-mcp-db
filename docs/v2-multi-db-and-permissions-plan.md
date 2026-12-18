# Version 2 Implementation Plan: Multiple Databases per Provider & Extended Account Permissions

> **Status:** Planned (Target: start after Version 1 is deployed and verified on VPS)
> **Scope:**
> 1. Support **multiple named database connections per provider** (`mssql`, `mongo`, `pg`) with a new `list_databases` MCP tool and per-database routing/isolation.
> 2. Extend **account-level access control** (`allowedDatabases`, `allowedIps`) for both API Keys and OAuth Clients.
> 3. Refactor the monolithic `data/adminPage.html` into a **modular ES Modules Admin UI** under `public/admin/` (zero build step, stricter CSP, bundled in Docker image outside `./data`).

---

## 1. Objectives

### 1.1 Multiple Databases per Provider
- Allow configuring any number of databases for SQL Server, MongoDB, and PostgreSQL in `data/databases.json` (e.g., `pg-sales`, `pg-analytics`, `mssql-erp`, `mongo-logs`).
- Give each database a unique `id`, human-readable `name`, and short `description` so AI chat apps can discover and select the right database accurately via a new **`list_databases`** MCP tool.
- Support both **provider-level** (`MCP_ALLOWED_PROVIDERS`) and **database-level** (`MCP_ALLOWED_DATABASES`) container filtering in `.env`.
- Upgrade Redis metadata caching, live status heartbeats, Pub/Sub reload events, and 1-hour query logs to be keyed by `databaseId`.
- Upgrade the Admin UI **Databases** tab from 3 fixed cards to full CRUD (`Add`, `Edit`, `Delete`, `Test Connection`, `Enable/Disable`).
- Provide **zero-downtime automatic migration** from v1 `data/databases.json` (`{ mssql, mongo, pg }`) to v2 (`{ version: 2, connections: [...] }`), creating a backup file before rewriting.

### 1.2 Extended Account Permissions
- Add **`allowedDatabases`** to every API Key and OAuth Client in `data/accounts.json`:
  - Empty array `[]` (default) = access to all enabled databases on the endpoint.
  - Non-empty array (e.g., `["pg-sales", "mssql-erp"]`) = caller can ONLY see and query those databases.
- Add **`allowedIps`** to every API Key and OAuth Client in `data/accounts.json`:
  - Empty array `[]` (default) = access from any IP address.
  - Non-empty array (e.g., `["203.0.113.10", "10.0.0.0/8", "2001:db8::/32"]`) = requests from non-matching IPs are rejected with `403 Forbidden`.
- Maintain 100% backward compatibility with existing v1 `data/accounts.json` files (new fields default to `[]`).

---

## 2. Data Schemas & Backward-Compatible Migration

### 2.1 `data/databases.json` (Version 2)

Change from 3 singleton keys to a `version: 2` structure containing a `connections` array (discriminated union by `provider`):

```json
{
  "version": 2,
  "connections": [
    {
      "id": "mssql-erp",
      "name": "ERP Production (Read-Only)",
      "description": "Orders, invoices, inventory, and customer master data",
      "provider": "mssql",
      "enabled": true,
      "mode": "params",
      "connectionString": "",
      "host": "10.0.0.10",
      "port": 1433,
      "user": "mcp_ro",
      "password": "secret",
      "database": "ERP_DB",
      "encrypt": true,
      "trustServerCertificate": true,
      "allowedTables": ["dbo.Orders", "dbo.Customers"]
    },
    {
      "id": "pg-sales",
      "name": "Sales Analytics",
      "description": "Daily revenue rollups and marketing funnel metrics",
      "provider": "pg",
      "enabled": true,
      "mode": "params",
      "connectionString": "",
      "host": "10.0.0.20",
      "port": 5432,
      "user": "mcp_ro",
      "password": "secret",
      "database": "sales_db",
      "ssl": false,
      "rejectUnauthorized": false,
      "allowedTables": []
    },
    {
      "id": "mongo-events",
      "name": "App Events",
      "description": "User clickstream and webhook delivery logs",
      "provider": "mongo",
      "enabled": false,
      "mode": "uri",
      "uri": "",
      "host": "127.0.0.1",
      "port": 27017,
      "user": "",
      "password": "",
      "database": "events",
      "authSource": "admin",
      "allowedCollections": []
    }
  ]
}
```

#### Validation Rules
- `id`: required, `1..64` chars, regex `/^[a-zA-Z0-9._-]+$/`, **globally unique** across all connections.
- `name`: required, `1..120` chars.
- `description`: optional string, max `500` chars (default `""`). Shown to AI in `list_databases`.
- `provider`: `'mssql' | 'mongo' | 'pg'`.
- Provider-specific validation remains identical to v1 (when `enabled: true`, required connection fields must be present).

#### Automatic v1 → v2 Migration (`src/db/index.ts`)
When `readDatabasesFile()` loads a JSON object without `connections` (v1 shape `{ mssql, mongo, pg }`):
1. Save a one-time backup copy to `data/databases.v1.backup.json` (if not already present and disk is writable).
2. Convert each present v1 provider block into a connection entry with deterministic IDs:
   - `mssql` → `id: "mssql-default"`, `name: "SQL Server (Default)"`
   - `mongo` → `id: "mongo-default"`, `name: "MongoDB (Default)"`
   - `pg` → `id: "pg-default"`, `name: "PostgreSQL (Default)"`
3. Validate the converted v2 structure and atomically persist `data/databases.json` (gracefully warning without crashing if mounted `:ro` in a worker container).

---

### 2.2 `data/accounts.json` (Extended Permissions)

Add two optional fields (both default to `[]`) to both `ApiKeyAccountSchema` and `OAuthClientAccountSchema`:

```json
{
  "apiKeys": [
    {
      "id": "admin",
      "name": "Admin Local",
      "key": "...",
      "enabled": true,
      "expiresAt": null,
      "allowedDatabases": [],
      "allowedIps": []
    },
    {
      "id": "sales-bot",
      "name": "Sales Reporting Bot",
      "key": "...",
      "enabled": true,
      "expiresAt": null,
      "allowedDatabases": ["pg-sales", "mssql-erp"],
      "allowedIps": ["203.0.113.10", "10.10.0.0/16"]
    }
  ],
  "oauthClients": [
    {
      "clientId": "user-an",
      "clientSecret": null,
      "name": "Nguyen Van An",
      "approvalPassword": "scrypt$...",
      "enabled": true,
      "redirectUris": ["https://gemini.google.com/callback"],
      "scopes": ["mcp:read"],
      "allowedDatabases": ["pg-sales"],
      "allowedIps": []
    }
  ]
}
```

#### Field Semantics
- `allowedDatabases: string[]` (default `[]`):
  - `[]` = unrestricted (allowed to access every enabled database served by the container).
  - `["pg-sales"]` = restricted strictly to the listed database IDs.
  - Note: Does not fail startup if a referenced ID is later disabled or removed (simply grants no access to missing IDs); Admin UI highlights any stale/unknown database IDs with a warning badge.
- `allowedIps: string[]` (default `[]`):
  - `[]` = unrestricted (any IP allowed).
  - Each entry must be a valid **IPv4 address**, **IPv6 address**, **IPv4 CIDR** (`a.b.c.d/0..32`), or **IPv6 CIDR** (`.../0..128`).

---

## 3. Effective Access & Precedence Rules

A database connection is usable on an incoming MCP request **only if all 3 layers permit it**:

| Layer | Source | Rule |
| :--- | :--- | :--- |
| **1. Container Scope** | `.env` (`MCP_ALLOWED_PROVIDERS`, `MCP_ALLOWED_DATABASES`) | Provider allowed (unset = all) **AND** database ID allowed (unset = all) |
| **2. Database Toggle** | `data/databases.json` | `connection.enabled === true` |
| **3. Account Permission** | `data/accounts.json` | `account.allowedDatabases.length === 0` **OR** `account.allowedDatabases.includes(connection.id)` |

### New Optional `.env` Variable

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `MCP_ALLOWED_DATABASES` | *(unset)* | Optional comma-separated allowlist of database `id`s this container is allowed to load (e.g., `pg-sales,pg-hr` or `none`). Unset = allow all enabled databases permitted by `MCP_ALLOWED_PROVIDERS`. |

**Combined container rule:**
- `MCP_ALLOWED_PROVIDERS=pg` + `MCP_ALLOWED_DATABASES` unset → loads **all enabled `pg`** connections.
- `MCP_ALLOWED_PROVIDERS=pg` + `MCP_ALLOWED_DATABASES=pg-sales` → loads **only `pg-sales`**.
- `MCP_ALLOWED_PROVIDERS=none` or `MCP_ALLOWED_DATABASES=none` → opens **0 pools** (used by `mcp-admin`).

---

## 4. IP Allowlist Design (`src/net/ipFilter.ts`)

Use Node.js built-in **`node:net` (`net.isIP`, `net.BlockList`)** — zero external dependencies:

- **Normalization**:
  - Strip IPv4-mapped IPv6 prefix (`::ffff:127.0.0.1` → `127.0.0.1`) so rules like `127.0.0.1` or `10.0.0.0/8` match seamlessly on dual-stack Docker/Linux sockets.
  - Normalize IPv6 loopback `::1` cleanly.
- **Validation helper (`isValidIpOrCidr(rule: string): boolean`)**:
  - Used by Zod validation in `src/accounts.ts` so invalid entries (e.g. `999.1.1.1` or `10.0.0.1/40`) are rejected with HTTP `400` in Admin API and on startup.
- **Matcher (`isIpAllowed(clientIp: string, allowedIps: string[]): boolean`)**:
  - If `allowedIps.length === 0`, return `true`.
  - Build a `net.BlockList` (can be cached per rule set or evaluated directly — very fast for small allowlists) with `addAddress` / `addSubnet` and check normalized `clientIp`.
- **Enforcement points**:
  1. **`POST /mcp`** (in `authenticateMcpRequest` in `src/mcp/index.ts`):
     - After validating the API key or OAuth access token, extract client IP (`req.ip || req.socket.remoteAddress`) and check `isIpAllowed(ip, account.allowedIps)`.
     - On mismatch: log audit warning (`[Auth] IP blocked for account ...`) and return `403 Forbidden`:
       ```json
       { "error": "ip_not_allowed", "error_description": "Client IP is not permitted for this account." }
       ```
  2. **OAuth endpoints (`/oauth/authorize`, `/oauth/token`)**:
     - See **Section 9 (Open Decisions)** regarding whether `allowedIps` should be enforced only on `/mcp` + `/oauth/token` or also on `/oauth/authorize` (important because cloud chat apps like ChatGPT/Gemini call `/mcp` from cloud egress IPs, whereas the human approves `/oauth/authorize` from their office/home browser IP).

---

## 5. MCP Tools Design (`src/mcp/`)

### 5.1 Per-Request Account-Scoped Tool Registration
Because `POST /mcp` already runs inside `runWithMcpRequestContext(ctx, ...)` and creates a stateless `McpServer` per request:
- Add `allowedDatabases: string[]` to `McpAuthInfo` / `McpRequestContext` (`src/mcp/context.ts`).
- `createMcpServer(clients, redis)` receives only the **connections visible to this account** (already filtered by container env + `enabled` + `account.allowedDatabases`).
- Benefit: If an account is restricted to `["pg-sales"]`, `tools/list` only advertises `list_databases` + `pg_*` — it never exposes `mssql_*` or `mongo_*` tools to that account.

### 5.2 New Tool: `list_databases`
Registered whenever at least 1 database is available to the caller:
- **Name**: `list_databases`
- **Input schema**:
  - `provider?: 'mssql' | 'mongo' | 'pg'` (optional filter)
- **Output**:
  ```json
  {
    "count": 2,
    "databases": [
      {
        "id": "pg-sales",
        "name": "Sales Analytics",
        "provider": "pg",
        "description": "Daily revenue rollups and marketing funnel metrics"
      },
      {
        "id": "mssql-erp",
        "name": "ERP Production (Read-Only)",
        "provider": "mssql",
        "description": "Orders, invoices, inventory, and customer master data"
      }
    ]
  }
  ```
- **Security**: Never returns `host`, `port`, `user`, `password`, `uri`, `connectionString`, or raw server `database` name unless explicitly desired (using `name` + `description` keeps infrastructure opaque).

### 5.3 Updating Provider Tools (`mssql_*`, `mongo_*`, `pg_*`)
Add an optional `databaseId` input parameter to every tool:
- `mssql_list_tables`, `mssql_describe_table`, `mssql_run_select_query`
- `mongo_list_collections`, `mongo_describe_collection`, `mongo_list_indexes`, `mongo_find_documents`, `mongo_aggregate`
- `pg_list_tables`, `pg_describe_table`, `pg_run_select_query`

**Resolution helper (`resolveProviderClient(clientsMap, databaseId)`):**
1. If `databaseId` is provided:
   - Look up `clientsMap.get(databaseId)`.
   - If not found (doesn't exist, disabled, or not in `account.allowedDatabases`), return an MCP tool error:
     `Database "${databaseId}" is not available. Call list_databases to see accessible databases.`
2. If `databaseId` is omitted:
   - If `clientsMap.size === 1`: automatically use that single connection (**100% backward-compatible** with single-DB prompts!).
   - If `clientsMap.size > 1`: return a clear MCP tool error:
     `Multiple <provider> databases are available (${Array.from(clientsMap.keys()).join(', ')}). Specify "databaseId" or call list_databases first.`

---

## 6. Redis, Query Logging & Multi-Container Sync

### 6.1 `src/redis.ts` Updates
- **Reload events (`ReloadEvent`)**:
  ```ts
  export interface ReloadEvent {
    scope: 'accounts' | 'databases';
    databaseId?: string;
    provider?: McpProvider;
    senderId: string;
    timestamp: string;
  }
  ```
- **Live DB status heartbeats**:
  - Key changes from `<prefix>:status:<provider>` → `<prefix>:status:db:<databaseId>` (30s TTL).
  - `RemoteDbStatus` includes `{ databaseId, provider, enabled, connected, target, updatedAt }`.
- **Metadata cache**:
  - Key changes from `<prefix>:cache:<provider>:<key>` → `<prefix>:cache:db:<databaseId>:<key>`.
  - `invalidateDatabaseCache(databaseId)` clears only that connection's cached schema metadata.
- **Query Logs (`QueryLogEntry`)**:
  - Add `databaseId: string` field to `QueryLogEntry` and `QueryLogMeta`.
  - Support optional `databaseId` filter in `redis.getQueryLogs({ provider, databaseId, status, accountId, limit })`.

### 6.2 `src/db/logger.ts` Updates
- Require `databaseId` in `QueryLogMeta<T>` (passed by `SqlServerClient`, `MongoDbClient`, `PostgresClient` instances).
- Include `databaseId` in both console logs (`[DB Query][pg:pg-sales] runSelectQuery`) and Redis `QueryLogEntry`.

---

## 7. Admin API & Admin UI Updates

### 7.1 Admin API (`src/admin.ts`)
- **Accounts**:
  - Extend `POST/PATCH /admin/api/api-keys` and `POST/PATCH /admin/api/oauth-clients` to accept `allowedDatabases?: string[]` and `allowedIps?: string[]`.
  - Include `allowedDatabases` and `allowedIps` in `GET /admin/api/accounts`.
- **Databases (CRUD)**:
  - `GET /admin/api/databases` — returns `{ connections: MaskedDatabaseConnection[] }` enriched with Redis remote status for connections not locally opened on `mcp-admin`.
  - `POST /admin/api/databases` — creates a new connection, validates, persists atomically, opens/warms pool (if allowed on this container), publishes Redis reload.
  - `PUT /admin/api/databases/:id` — updates an existing connection (preserving existing masked password/URI/connectionString when left blank), hot-swaps pool, invalidates Redis cache for `:id`, publishes Redis reload.
  - `DELETE /admin/api/databases/:id` — closes pool, removes from `databases.json`, invalidates Redis cache, publishes Redis reload.
  - `POST /admin/api/databases/test` & `POST /admin/api/databases/:id/test` — tests connection using a temporary pool (merges saved credentials when `:id` is provided).
- **Logs**:
  - Extend `GET /admin/api/logs` with optional `?databaseId=` query filter.

### 7.2 Modular Admin UI Refactor (`public/admin/` — Native ES Modules)

Replace the monolithic `data/adminPage.html` (~2,800+ lines) with a clean, zero-build modular frontend under `public/admin/` served by Express (`express.static` mounted at `/admin/assets`, with `GET /admin` serving `public/admin/index.html`):

```text
public/admin/
├── index.html          # Lightweight HTML shell (login, topbar, tab nav, panel containers, modals)
├── styles.css          # Shared dark-theme styles
└── js/
    ├── state.js        # Shared client state (accounts, databases, logs, active tab)
    ├── api.js          # apiFetch, toast, secret banner, copy & DOM helpers
    ├── accounts.js     # API Keys & OAuth Clients tables + modals (with allowedDatabases & allowedIps)
    ├── databases.js    # Databases CRUD grid/table + Add/Edit/Test modal
    ├── logs.js         # Logs tab (Normal/Group burst view, auto-refresh timer, expand/copy, databaseId filter)
    └── main.js         # Boot, login/logout, hash-based tab routing (#api-keys, #oauth-clients, #databases, #logs), global Refresh
```

#### Key Architectural Benefits
- **Zero frontend build step**: Uses native browser `<script type="module" src="/admin/assets/js/main.js">`; no React/Vite/bundler required.
- **Tighter CSP**: Removes `script-src 'unsafe-inline'` (`default-src 'self'; style-src 'self'; script-src 'self'`).
- **Docker volume separation**: Moving UI files from `data/` to `public/` (copied in `Dockerfile`) ensures deploying a new Docker image automatically updates the Admin UI without being shadowed by the host `./data` volume (which now holds only mutable JSON configs).
- **Bookmarkable tabs**: Hash navigation (`#api-keys`, `#oauth-clients`, `#databases`, `#logs`) supports browser Back/Forward without full page reloads.

#### Version 2 UI Feature Additions
- **Databases Tab (`js/databases.js`)**:
  - Replace the 3 fixed cards with a clean **Databases** list/card view + filter by provider (`All`, `mssql`, `mongo`, `pg`) + **`+ Add Database`** button.
  - Each card/row shows: `ID`, `Name`, `Provider` badge, `Description`, `Status` (`Connected` / `Disconnected` / `Disabled`), `Target`, and `Edit` / `Test` / `Enable-Disable` / `Delete` actions.
  - **Add / Edit Database Modal**:
    - Common fields: `ID` (read-only on edit), `Provider` (`mssql` / `mongo` / `pg`, read-only on edit), `Name`, `Description`, `Enabled` toggle.
    - Dynamic provider section: shows the matching MSSQL / MongoDB / PostgreSQL fields (`mode`, URI/ConnectionString or Host/Port/User/Password/Database/TLS, `allowedTables` or `allowedCollections`).
    - Modal footer: `Test Connection`, `Cancel`, `Save & Apply`.
- **API Keys & OAuth Clients Tabs + Modals (`js/accounts.js`)**:
  - Add **Databases** column (badge: `All` or list/count of allowed DB IDs) and **IPs** column (badge: `Any` or count/preview of allowed IPs).
  - In Create/Edit modals:
    - **Allowed Databases**: checkbox list generated dynamically from `state.databases.connections` (with `"Allow all databases (leave unchecked)"` hint).
    - **Allowed IPs / CIDRs**: textarea (one IP or CIDR per line, e.g., `203.0.113.10` or `10.0.0.0/8`; empty = any IP).
- **Logs Tab (`js/logs.js`)**:
  - Add `Database` filter dropdown (`All Databases` + configured IDs).
  - Display `databaseId` alongside `provider` badge (in both **Normal** and **Group** views).

---

## 8. Suggested Implementation Phases (When Ready)

1. **Phase 2.1 — Core IP Filter & Account Permissions**:
   - Add `src/net/ipFilter.ts`, extend `src/accounts.ts` (`allowedDatabases`, `allowedIps`), enforce IP allowlist in `src/mcp/index.ts` (and OAuth per decision below), update `src/mcp/context.ts`.
2. **Phase 2.2 — Multi-DB Manager & Auto-Migration**:
   - Refactor `src/db/index.ts` to `version: 2` connections map + v1→v2 auto-migration + `MCP_ALLOWED_DATABASES` in `src/config.ts`.
   - Pass `databaseId` into `SqlServerClient`, `MongoDbClient`, `PostgresClient`, and `src/db/logger.ts`.
3. **Phase 2.3 — MCP Tools (`list_databases` + `databaseId`) & Redis Sync**:
   - Add `list_databases` and `databaseId` routing in `src/mcp/index.ts`, `mssql.ts`, `mongodb.ts`, `pg.ts`.
   - Update `src/redis.ts` and `src/index.ts` for per-database status, cache keys, reload events, and log filtering.
4. **Phase 2.4 — Admin API & Modular Admin UI (`public/admin/`)**:
   - Upgrade `src/admin.ts` to Database CRUD + extended Account fields + `databaseId` log filter + serve `public/admin/` assets with tightened CSP.
   - Refactor `data/adminPage.html` into `public/admin/` (`index.html`, `styles.css`, `js/{state,api,accounts,databases,logs,main}.js`) and implement Databases CRUD modal, Account permissions inputs/badges, and Logs `databaseId` column/filter.
   - Update `Dockerfile` to copy `public/` into the image.
5. **Phase 2.5 — Docs, Docker Examples & Automated Verification**:
   - Update `data/databases.example.json`, `data/accounts.example.json`, `.env.example`, `docker-compose.multi.yml`, `README.md`, `deploy-vps-guide.md`.
   - Run full integration test suite: v1→v2 migration, multi-DB routing, `list_databases` filtering per account, IPv4/IPv6/CIDR blocking (`403`), Admin CRUD, and Redis reload/cache invalidation.

---

## 9. Open Decisions to Confirm Before Starting Version 2

1. **`allowedIps` on OAuth flows**:
   - Should `allowedIps` apply **only to `/mcp` (and `/oauth/token`)**, or also to **`/oauth/authorize`**?
   - *Context:* If a user connects from a cloud chat app (ChatGPT/Gemini/Claude web), `/oauth/authorize` is visited by the **user's browser IP**, whereas `/mcp` is called by the **chat provider's cloud server IP**. Checking `allowedIps` on `/mcp` works cleanly for fixed-IP API keys and self-hosted agents; if applied to `/oauth/authorize`, users must also whitelist their browser IP.
2. **Deleting a database referenced by accounts**:
   - When deleting a database ID in Admin UI that is listed in some account's `allowedDatabases`, should we:
     - **(Recommended)** Warn in the delete confirmation dialog and allow delete (leaving a visible "missing DB" tag on affected accounts until edited), **or**
     - Block deletion until removed from all accounts?
3. **Default connection IDs on v1 → v2 auto-migration**:
   - Are `mssql-default`, `mongo-default`, and `pg-default` good default IDs for auto-migrating existing v1 `data/databases.json` entries (editable later by recreating or via a rename option)?
