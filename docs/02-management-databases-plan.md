# Implementation Plan: JSON-Based Database Configuration (`data/databases.json`) & Template Renaming

## 1. Objective

1. **Move SQL Server & MongoDB configuration out of `.env` into `data/databases.json`** (git-ignored, with `data/databases.example.json` tracked), following the same fail-fast + hot-reload pattern as `data/accounts.json`.
2. **Add a `DatabaseManager` (`src/db/manager.ts`)** that validates `data/databases.json` with Zod at startup, manages live `SqlServerClient` and `MongoDbClient` pools, supports **Test Connection** before saving, performs **atomic writes** (`data/databases.json.tmp` → `data/databases.json`), and **hot-reloads pools** (closing old pools cleanly) without restarting the server.
3. **Add a "Databases" tab to the `/admin` Management UI** so admins can view connection status, test connections, toggle providers, update credentials, and manage `allowedTables` / `allowedCollections`.
4. **Rename external HTML templates for clarity**:
   - `data/adminAccountsPage.html` → `data/adminPage.html`
   - `data/approveAdminPage.html` → `data/oauthApprovedPage.html`

---

## 2. File Layout, Git & Docker Strategy

| File | Tracked in Git? | Action |
| :--- | :---: | :--- |
| `data/databases.json` | **No** (ignored) | Runtime SQL Server & MongoDB configs. |
| `data/databases.json.tmp` | **No** (ignored) | Temp file for atomic writes. |
| `data/databases.example.json` | **Yes** | New template file with placeholder values. |
| `data/adminPage.html` | **Yes** | Renamed from `data/adminAccountsPage.html` + new **Databases** tab. |
| `data/oauthApprovedPage.html` | **Yes** | Renamed from `data/approveAdminPage.html`. |
| `.gitignore` / `.dockerignore` | **Yes** | Add `data/databases.json` and `data/databases.json.tmp`. |
| `Dockerfile` / `docker-compose.yml` | **Yes** | Already copy `data/*.html` and mount `./data:/app/data` (no structural change needed). |

---

## 3. Proposed Schema for `data/databases.json`

Validated on startup and on every `/admin` save using **Zod**:

```json
{
  "mssql": {
    "enabled": true,
    "mode": "connectionString",
    "connectionString": "Server=127.0.0.1,1433;Database=master;User Id=sa;Password=change_me;Encrypt=false;TrustServerCertificate=true;",
    "host": "127.0.0.1",
    "port": 1433,
    "user": "sa",
    "password": "",
    "database": "master",
    "encrypt": false,
    "trustServerCertificate": true,
    "allowedTables": []
  },
  "mongo": {
    "enabled": false,
    "mode": "uri",
    "uri": "mongodb://127.0.0.1:27017/mydb",
    "host": "127.0.0.1",
    "port": 27017,
    "user": "",
    "password": "",
    "database": "mydb",
    "authSource": "admin",
    "allowedCollections": []
  }
}
```

### Validation & Startup Rules

- **`mssql`**:
  - `enabled`: `boolean` (default `false`)
  - `mode`: `'connectionString' | 'params'` (default `'connectionString'`)
  - When `enabled === true`:
    - If `mode === 'connectionString'`: `connectionString` must be non-empty.
    - If `mode === 'params'`: `host`, `port` (1–65535), `user`, `password`, and `database` are required.
  - `allowedTables`: `string[]` (normalized/trimmed, empty = allow all tables).
- **`mongo`**:
  - `enabled`: `boolean` (default `false`)
  - `mode`: `'uri' | 'params'` (default `'uri'`)
  - When `enabled === true`:
    - If `mode === 'uri'`: `uri` must start with `mongodb://` or `mongodb+srv://`.
    - If `mode === 'params'`: `host`, `port` (1–65535), and `database` are required.
  - `allowedCollections`: `string[]` (normalized/trimmed, empty = allow all collections).
- **Startup Fail-Fast**:
  - If `data/databases.json` does not exist → throw explicit error (`Databases file not found at "<path>". Copy data/databases.example.json to data/databases.json and configure your databases.`).
  - If invalid JSON or Zod validation fails → throw clear error and abort startup.
  - Note: Allowing both `mssql.enabled = false` and `mongo.enabled = false` is valid so the server can still boot and be configured via `/admin`.

---

## 4. `.env` Changes (Before vs After)

| Env Variables | Before | After |
| :--- | :--- | :--- |
| `MCP_PROVIDERS` | `.env` | **Removed** → derived from `mssql.enabled` & `mongo.enabled` in `data/databases.json` |
| `DB_CONNECTION_STRING`, `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_ENCRYPT`, `DB_TRUST_SERVER_CERTIFICATE`, `ALLOWED_TABLES` | `.env` | **Removed** → `data/databases.json` (`mssql`) |
| `MONGO_URI`, `MONGO_DB_NAME`, `MONGO_HOST`, `MONGO_PORT`, `MONGO_USER`, `MONGO_PASSWORD`, `MONGO_AUTH_SOURCE`, `MONGO_ALLOWED_COLLECTIONS` | `.env` | **Removed** → `data/databases.json` (`mongo`) |
| `HOST`, `PORT`, `PUBLIC_URL`, `CORS_ALLOWED_ORIGINS`, `OAUTH_TOKEN_SECRET`, `ADMIN_UI_ENABLED`, `ADMIN_PASSWORD` | `.env` | **Stays in `.env`** (server & admin bootstrap config) |

---

## 5. Planned Code Changes (File by File)

### 5.1 New Module: `src/db/manager.ts`
- Export `DbConfig`, `MongoConfig`, `McpProvider` types (moved from `src/config.ts`).
- Define Zod schemas: `MssqlSettingsSchema`, `MongoSettingsSchema`, `DatabasesDataSchema`.
- Export `DatabaseValidationError` (maps to HTTP `400` in `/admin`).
- Export `DatabaseManager` class:
  - Holds `filePath`, `data: DatabasesData`, live `sqlClient?: SqlServerClient`, live `mongoClient?: MongoDbClient`, and a serialized `writeChain` for atomic writes (`data/databases.json.tmp` → `fs.renameSync` → `data/databases.json`).
  - **Runtime getters**:
    - `getClients(): { sqlClient?: SqlServerClient; mongoClient?: MongoDbClient }`
    - `getEnabledProviders(): McpProvider[]`
    - `getHealthStatus()` — `{ providers, sql: { enabled, connected }, mongo: { enabled, connected } }`
    - `getMaskedConfig()` — returns safe config for `/admin` UI:
      - Masks `mssql.connectionString` (e.g. hides `Password=...`) and `mssql.password` (returns `hasPassword` / `hasConnectionString` flags + masked previews, never raw secrets).
      - Masks `mongo.uri` (hides credentials in URI) and `mongo.password` (returns `hasPassword` / `hasUri` flags + masked previews).
      - Includes live `connected` and `target` status for both.
  - **Lifecycle**:
    - `warmup(): void` — warms up enabled pools on startup (same non-blocking behavior with error logging as current `src/index.ts`).
    - `closeAll(): Promise<void>` — gracefully closes active SQL & Mongo clients on `SIGINT`/`SIGTERM`.
  - **Hot-Reload Mutations** (called from `/admin`):
    - `updateMssql(patch)` — merges patch (leaving `connectionString` or `password` blank preserves existing stored secret), validates with Zod, writes `data/databases.json` atomically, swaps `this.sqlClient` with a new `SqlServerClient` (or `undefined` if disabled), warms up the new pool, and closes the old pool in the background.
    - `updateMongo(patch)` — same atomic write + hot-swap + graceful old client close for `MongoDbClient`.
  - **Connection Testing** (called from `/admin` without mutating active pools):
    - `testMssql(candidatePatch)` — merges with existing secrets if blank, builds a temporary `SqlServerClient`, runs `await temp.getPool()`, closes it in `finally`, returns `{ ok: true, target }` or `{ ok: false, error }`.
    - `testMongo(candidatePatch)` — merges with existing secrets if blank, builds a temporary `MongoDbClient`, runs `await temp.connect()`, closes it in `finally`, returns `{ ok: true, target }` or `{ ok: false, error }`.
- Export `getDefaultDatabasesFilePath()` and `loadDatabaseManager(filePath?)`.

### 5.2 Update `src/db/sql.ts` & `src/db/mongo.ts`
- Update `DbConfig` import in `src/db/sql.ts` and `MongoConfig` import in `src/db/mongo.ts` to import from `./manager.js`.

### 5.3 Update `src/config.ts`
- Remove `McpProvider`, `DbConfig`, `MongoConfig`, `PROVIDER_ALIASES`, `parseProviders`, `loadDbConfig`, `loadMongoConfig`, and `db`/`mongo`/`providers`/`allowedTables` from `AppConfig`.
- Keep `host`, `port`, `publicUrl`, `corsAllowedOrigins`, `oauth`, and `admin`.

### 5.4 Update `src/mcp/index.ts`
- Change `registerMcpRoutes(app, config, getClients, accountStore)` (or accept `databaseManager: DatabaseManager`) so each `POST /mcp` request calls `databaseManager.getClients()` dynamically and immediately picks up hot-reloaded SQL/Mongo connections.

### 5.5 Rename Templates & Update `src/oauth.ts` + `src/admin.ts`
- Rename `data/approveAdminPage.html` → `data/oauthApprovedPage.html`, and update `loadApprovalPageTemplate` default path in `src/oauth.ts`.
- Rename `data/adminAccountsPage.html` → `data/adminPage.html`, and update `loadAdminPageTemplate` default path in `src/admin.ts`.
- Update `registerAdminRoutes(app, config, accountStore, databaseManager, adminPageTemplate?)` in `src/admin.ts` to add protected routes:
  - `GET /admin/api/databases` — returns `databaseManager.getMaskedConfig()`.
  - `PUT /admin/api/databases/mssql` — updates & hot-reloads MSSQL config.
  - `PUT /admin/api/databases/mongo` — updates & hot-reloads MongoDB config.
  - `POST /admin/api/databases/mssql/test` — tests MSSQL connection without saving.
  - `POST /admin/api/databases/mongo/test` — tests MongoDB connection without saving.
- Update `data/adminPage.html`:
  - Update title/heading to **MCP Admin Manager**.
  - Add 3rd tab **Databases** with SQL Server & MongoDB configuration forms:
    - Live status badge (`Connected` / `Disconnected` / `Disabled`) + target display.
    - Enable/Disable toggle + Mode selector (`Connection String / URI` vs `Host & Params`).
    - Secret inputs with "Leave blank to keep existing" behavior.
    - `Allowed Tables` / `Allowed Collections` (comma or newline separated).
    - **Test Connection** button (displays inline success/error result) and **Save & Apply** button (hot-reloads immediately).

### 5.6 Update `src/index.ts`
- Load `const databaseManager = loadDatabaseManager();` right after `loadAccountStore()` (fail-fast).
- Update `/health` to return `{ status: 'ok', ...databaseManager.getHealthStatus() }`.
- Pass `databaseManager` to `registerAdminRoutes` and `registerMcpRoutes`.
- Call `databaseManager.warmup()` in `app.listen(...)` and `await databaseManager.closeAll()` in `shutdown(...)`.

### 5.7 Update Ignore Files, Templates, & Docs
- `.gitignore` & `.dockerignore`: Add `data/databases.json` and `data/databases.json.tmp`.
- Create `data/databases.example.json`.
- Update `.env.example` and `README.md` (documenting `data/databases.json`, renamed HTML templates `data/adminPage.html` and `data/oauthApprovedPage.html`, and the `/admin` Databases tab).

---

## 6. Verification Plan

1. **Typecheck & Build**: `npm run typecheck && npm run build`.
2. **Fail-Fast Init Checks**:
   - Missing `data/databases.json` → throws clear error.
   - Invalid JSON / missing required fields when enabled → throws `DatabaseValidationError`.
   - Missing `data/oauthApprovedPage.html` or `data/adminPage.html` → throws clear error.
3. **Admin API & Hot-Reload Checks** (with temporary `databases.json` in `os.tmpdir()`):
   - `GET /admin/api/databases` requires admin session (`401` unauthenticated, `200` with masked secrets when authenticated).
   - `PUT /admin/api/databases/mssql` & `PUT /admin/api/databases/mongo` persist atomically to disk, preserve existing secrets when left blank, and immediately update `/health` providers and `/mcp` `tools/list` (enabling/disabling `mssql_*` and `mongo_*` tools without restarting the server).
   - `POST /admin/api/databases/mssql/test` & `POST /admin/api/databases/mongo/test` validate inputs and return structured `{ ok, error }` results cleanly without mutating active pools.
4. **Template Rename Checks**:
   - `GET /admin` serves `data/adminPage.html`.
   - `GET /oauth/authorize` serves `data/oauthApprovedPage.html`.
