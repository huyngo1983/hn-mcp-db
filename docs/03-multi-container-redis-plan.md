# Implementation Plan: Multi-Container Split (Env Provider Flags) + Redis Sync & Cache

## 1. Objective

Enable running the same `hn-mcp-db` Docker image in either:
- **Single-container mode** (default, zero Redis required — identical to current behavior), OR
- **4-container split mode on VPS**:
  1. `mcp-mssql` — serves `/mcp` + `/oauth/*` for **SQL Server only** (`ADMIN_UI_ENABLED=false`)
  2. `mcp-mongo` — serves `/mcp` + `/oauth/*` for **MongoDB only** (`ADMIN_UI_ENABLED=false`)
  3. `mcp-pg` — serves `/mcp` + `/oauth/*` for **PostgreSQL only** (`ADMIN_UI_ENABLED=false`)
  4. `mcp-admin` — serves `/admin` **Admin UI only** (`MCP_ENABLED=false`, `MCP_ALLOWED_PROVIDERS=none`)

Using **Redis** (optional via `REDIS_URL`) for:
1. **Pub/Sub live reload**: Changes made in `mcp-admin` immediately reload `accounts.json` and `databases.json` across `mcp-mssql`, `mcp-mongo`, and `mcp-pg`.
2. **Live DB status reporting**: DB containers publish connection status heartbeats to Redis so `mcp-admin` displays accurate **Connected / Disconnected** badges even though `mcp-admin` holds no live DB pools.
3. **Shared OAuth authorization codes**: Single-use `GETDEL` codes with 5-minute TTL in Redis (with automatic fallback to in-memory `Map` when `REDIS_URL` is unset).
4. **Metadata caching**: Short-TTL Redis cache for read-only schema/metadata lookups (`listTables`, `describeTable`, `listCollections`, `describeCollection`, `listIndexes`), automatically invalidated on provider reload.

---

## 2. Env Force-Flags & Precedence Rules

### New Optional Environment Variables (`.env`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `MCP_ALLOWED_PROVIDERS` | *(unset)* | Comma-separated allowlist of DB providers this container is allowed to run: `mssql`, `mongo`, `pg`, or `none`. |
| `MCP_ENABLED` | `true` | Set `false` on `mcp-admin` to disable `/mcp` and `/oauth/*` routes on that container. |
| `REDIS_URL` | *(unset)* | Redis connection URI (e.g., `redis://redis:6379` or `redis://:password@redis:6379/0`). When unset, runs in standalone in-memory mode. |
| `REDIS_PREFIX` | `hn-mcp-db` | Key & Pub/Sub channel namespace prefix in Redis. |
| `REDIS_CACHE_TTL_SECONDS` | `60` | TTL for schema/metadata cache (`0` disables metadata caching). |

### Effective Provider Resolution Rule

> **Key rule:** If `MCP_ALLOWED_PROVIDERS` is **not set (or empty)**, the container allows all providers and uses `data/databases.json` directly.

| `MCP_ALLOWED_PROVIDERS` in `.env` | `databases.json` `<provider>.enabled` | Effective Result in Container |
| :--- | :---: | :--- |
| *(unset / empty)* | `true` | **Runs** (uses `databases.json` as-is) |
| *(unset / empty)* | `false` | **Disabled** |
| `mssql` | `mssql.enabled = true`, `mongo.enabled = true` | **Only `mssql` runs** (`mongo` and `pg` are ignored/not connected) |
| `mssql` | `mssql.enabled = false` | **Disabled** (respects `databases.json` toggle) |
| `none` | any | **0 DB pools opened** (ideal for `mcp-admin`; **Test Connection** still works via temporary pools) |

---

## 3. Architecture Overview

```text
                    ┌──────────────────────────────┐
                    │   Nginx Proxy Manager (NPM)  │
                    └──────┬───────┬───────┬───────┘
          mcp-admin.*      │       │       │      mcp-pg.*
      ┌────────────────────┘       │       └────────────────────┐
      ▼                   mcp-mssql.* / mcp-mongo.*             ▼
┌────────────┐          ┌────────────┐ ┌────────────┐    ┌────────────┐
│ mcp-admin  │          │ mcp-mssql  │ │ mcp-mongo  │    │   mcp-pg   │
│ /admin only│          │ /mcp mssql │ │ /mcp mongo │    │  /mcp pg   │
└─────┬──────┘          └─────┬──────┘ └─────┬──────┘    └─────┬──────┘
      │ writes                │ reads        │ reads           │ reads
      ▼                       ▼              ▼                 ▼
  [ Shared Volume: ./data (accounts.json, databases.json) ]
      │                       ▲              ▲                 ▲
      │ PUBLISH reload        │ SUBSCRIBE    │ SUBSCRIBE       │ SUBSCRIBE
      │ GET status:*          │ SET status   │ SET status      │ SET status
      ▼                       ┴──────────────┴─────────────────┘
                    ┌──────────────────────────────┐
                    │            Redis             │
                    │  • Pub/Sub: reload channel   │
                    │  • Keys: status:<provider>   │
                    │  • Keys: oauth:code:<code>   │
                    │  • Keys: cache:<provider>:*  │
                    └──────────────────────────────┘
```

---

## 4. Planned Code Changes (File by File)

### 4.1 Dependency
- Install `ioredis` (`npm install ioredis` — includes built-in TypeScript types, handles reconnects cleanly, and supports dedicated subscriber connections).

### 4.2 New Module: `src/redis.ts` (`RedisCoordinator`)
Create a clean, optional Redis coordinator that gracefully no-ops when `REDIS_URL` is not configured:
- **Connections**:
  - `cmdClient`: standard `Redis` client for `GET`, `SET`, `GETDEL`, `PUBLISH`, and cache operations.
  - `subClient`: dedicated duplicate `Redis` client for `SUBSCRIBE` (required by Redis protocol).
  - `instanceId`: `crypto.randomUUID()` so a container ignores its own reload broadcasts.
- **Pub/Sub (`<prefix>:reload`)**:
  - `publishReload(event: { scope: 'accounts' | 'databases'; provider?: McpProvider }): Promise<void>`
  - `onReload(handler: (event) => Promise<void> | void): Promise<void>` — subscribes and ignores messages where `senderId === this.instanceId`.
- **Live DB Status Heartbeat (`<prefix>:status:<provider>`, TTL 30s)**:
  - `publishDbStatus(provider: McpProvider, status: { enabled: boolean; connected: boolean; target: string | null }): Promise<void>`
  - `getDbStatus(provider: McpProvider): Promise<{ enabled: boolean; connected: boolean; target: string | null; updatedAt: string } | null>`
- **OAuth Authorization Code Store (`<prefix>:oauth:code:<code>`, TTL 300s)**:
  - `saveAuthCode(code: string, record: AuthorizationCodeRecord, ttlSeconds: number): Promise<void>`
  - `consumeAuthCode(code: string): Promise<AuthorizationCodeRecord | null>` — atomic single-use `GETDEL` in Redis (falls back to in-memory `Map` when Redis is disabled).
- **Metadata Cache (`<prefix>:cache:<provider>:<key>`)**:
  - `getCachedJson<T>(provider: McpProvider, cacheKey: string): Promise<T | null>`
  - `setCachedJson(provider: McpProvider, cacheKey: string, value: unknown, ttlSeconds?: number): Promise<void>`
  - `invalidateProviderCache(provider: McpProvider): Promise<void>` — uses `SCAN` + `DEL` on `<prefix>:cache:<provider>:*` (non-blocking, safe for production).
- **Lifecycle**:
  - `close(): Promise<void>` — cleanly quits both `subClient` and `cmdClient` on `SIGINT`/`SIGTERM`.

### 4.3 Update `src/config.ts`
- Add to `AppConfig`:
  - `mcpEnabled: boolean` (from `MCP_ENABLED`, default `true`)
  - `allowedProviders: Set<McpProvider> | null` (from `MCP_ALLOWED_PROVIDERS`: `null` when unset/empty = allow all from `databases.json`; `new Set()` when `'none'`; validated subset of `'mssql' | 'mongo' | 'pg'` otherwise)
  - `redis?: { url: string; prefix: string; cacheTtlSeconds: number }` (defined only when `REDIS_URL` is non-empty)

### 4.4 Update `src/accounts.ts` (`AccountStore`)
- Add `reloadFromDisk(): AccountsSummary` — re-reads and validates `this.filePath` atomically into `this.data` (called when a Redis `scope: 'accounts'` reload event arrives).
- Add optional `onChange?: () => void | Promise<void>` hook triggered after successful `create`/`update`/`delete` mutations so `src/index.ts` publishes `{ scope: 'accounts' }` to Redis.

### 4.5 Update `src/db/index.ts` (`DatabaseManager`)
- Accept `allowedProviders: Set<McpProvider> | null` in `DatabaseManager` constructor & `loadDatabaseManager(filePath?, allowedProviders?)`:
  - Helper `isProviderAllowedByEnv(provider: McpProvider): boolean` → returns `true` if `allowedProviders === null` else `allowedProviders.has(provider)`.
  - Only build & warm up `sqlClient` / `mongoClient` / `pgClient` when **both** `isProviderAllowedByEnv(provider)` AND `data[provider].enabled === true`.
- Add `reloadFromDisk(provider?: McpProvider): void` — re-reads `data/databases.json`, validates it, and hot-swaps + closes old pool(s) for the allowed provider(s) without writing back to disk.
- Add optional `onChange?: (provider: McpProvider) => void | Promise<void>` hook triggered after `updateMssql` / `updateMongo` / `updatePg` so `src/index.ts` publishes `{ scope: 'databases', provider }` and invalidates `<prefix>:cache:<provider>:*`.
- Add `getMaskedConfigWithRemoteStatus(redis?: RedisCoordinator)` (or pass status overrides in `src/admin.ts`) so `mcp-admin` displays live `connected` / `target` status from Redis heartbeats for providers not running locally in `mcp-admin`, while still showing `allowedByEnv` / local status in single-container mode.

### 4.6 Metadata Caching in `src/db/sql.ts`, `src/db/mongo.ts`, `src/db/pg.ts` (or in `src/mcp/*.ts`)
- Cache only **read-only schema/metadata operations** when `RedisCoordinator` is active and `cacheTtlSeconds > 0`:
  - `mssql`: `listTables`, `describeTable`
  - `mongo`: `listCollections`, `describeCollection`, `listIndexes`
  - `pg`: `listTables`, `describeTable`
- Never cache `runSelectQuery`, `findDocuments`, `aggregate`, `countDocuments`, or `distinct` so data queries always return fresh results.
- Cache is automatically flushed for a provider whenever that provider's config is saved/reloaded.

### 4.7 Update `src/oauth.ts`
- Accept optional `redis?: RedisCoordinator` in `registerOAuthRoutes`.
- Use `redis.saveAuthCode` / `redis.consumeAuthCode` when Redis is enabled; keep existing in-memory `Map` fallback when standalone.

### 4.8 Update `src/admin.ts`
- `GET /admin/api/databases`: when `redis` is configured and a provider is not running locally in this container (e.g. `mcp-admin`), merge the live heartbeat status from `redis.getDbStatus(provider)` into `status: { connected, target }` so `/admin` badges stay accurate across all 4 containers!

### 4.9 Update `src/index.ts`
- Initialize `redis = config.redis ? createRedisCoordinator(config.redis) : undefined`.
- Pass `config.allowedProviders` into `loadDatabaseManager(undefined, config.allowedProviders)`.
- Wire `accountStore` & `databaseManager` `onChange` callbacks to `redis.publishReload(...)` (+ `redis.invalidateProviderCache(provider)`).
- Register `redis.onReload(...)` listener to call `accountStore.reloadFromDisk()` or `databaseManager.reloadFromDisk(event.provider)`.
- Start a lightweight heartbeat timer (every 10s, `unref()`ed) publishing status for locally-allowed providers to Redis (`TTL 30s`).
- Mount OAuth + `/mcp` routes only when `config.mcpEnabled === true`; mount `/admin` routes only when `config.admin.enabled === true`.
- Update `/health` to include `mcpEnabled`, `adminEnabled`, `redisConnected`, and `databaseManager.getHealthStatus()`.
- Close `redis` gracefully during `SIGINT`/`SIGTERM` shutdown.

### 4.10 Docker Compose & Docs
- Keep existing `docker-compose.yml` working for single-container deployments.
- Add `docker-compose.multi.yml` defining the 4 services (`mcp-admin`, `mcp-mssql`, `mcp-mongo`, `mcp-pg`) using a shared YAML anchor (`x-mcp-common`), shared `./data:/app/data`, external `npm_proxy` + `redis` networks, and expose-only port `3100`.
- Update `.env.example`, `README.md`, and `deploy-vps-guide.md` with instructions for the 4-container split + NPM Proxy Host setup.

---

## 5. Verification Plan

1. **Typecheck & Build**: `npm run typecheck && npm run build` exits `0`.
2. **Standalone Mode (no `REDIS_URL`, no `MCP_ALLOWED_PROVIDERS`)**:
   - Behaves identically to current single-container mode: uses `data/databases.json` directly, OAuth works in-memory, `/admin` hot-reloads locally.
3. **Env Force-Flag Filtering Tests**:
   - `MCP_ALLOWED_PROVIDERS` unset → uses all `enabled: true` providers in `databases.json`.
   - `MCP_ALLOWED_PROVIDERS=mssql` with `mssql.enabled=true, mongo.enabled=true` → only `mssql_*` tools registered, `mongoClient === undefined`.
   - `MCP_ALLOWED_PROVIDERS=mssql` with `mssql.enabled=false` → 0 DB clients (`databases.json` toggle respected).
   - `MCP_ALLOWED_PROVIDERS=none` + `MCP_ENABLED=false` → `/admin` works, `/mcp` returns `404`, 0 DB pools opened.
4. **Redis Multi-Instance Sync Tests** (if local Redis is reachable, or mocked/verified against Redis):
   - Two `AccountStore` + `DatabaseManager` instances sharing a temp `data/` directory + `RedisCoordinator`:
     - Creating/disabling an API key in Instance A (`mcp-admin`) publishes reload → Instance B (`mcp-mssql`) reloads automatically and accepts/rejects the key immediately.
     - Updating `mssql` config in Instance A publishes reload → Instance B reloads `mssql` pool and invalidates `mssql` metadata cache.
     - Instance B publishes heartbeat status → Instance A's `GET /admin/api/databases` displays Instance B's live `connected` & `target`.
     - OAuth `code` created on Instance A is consumed atomically via `GETDEL` on Instance B (and rejected on second use).
