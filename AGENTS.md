---
description: Project architecture, coding conventions, module boundaries, and security rules for hn-mcp-db.
---

# `hn-mcp-db` Project Rules & Architecture Guide

Follow these rules whenever modifying or extending this repository.

## 1. Communication & Workflow
- **Always respond in English**, even if the user includes Vietnamese phrases for explanation, unless the user explicitly asks to translate to Vietnamese.
- For major features or architectural changes, write a reviewable plan in `docs/NN-<topic>-plan.md` (numbered sequentially in implementation order) before implementing when requested.
- **Never run `git commit` or `git push`** unless explicitly asked by the user.

---

## 2. TypeScript & Runtime Conventions
- **Runtime**: Node.js 22+ with TypeScript strict mode (`tsconfig.json`) and native ESM (`"type": "module"`, `"module": "NodeNext"`, `"moduleResolution": "NodeNext"`).
- **Explicit `.js` extensions**: Every relative import in `src/**/*.ts` **must** end with `.js` (e.g., `import { loadConfig } from './lib/config.js'`).
- **Validation**: Use `zod` schemas for configuration, JSON store files, and MCP tool inputs.
- **Minimal dependencies**: Prefer Node.js built-in modules (`node:crypto`, `node:fs`, `node:net`, `node:path`, `node:async_hooks`) over adding external packages.

---

## 3. Directory Structure & Module Boundaries

Maintain strict separation of responsibilities across folders:

```text
hn-mcp-db/
├── src/
│   ├── index.ts          # Express bootstrap, CORS, /health, landing & 404 pages, Redis subscriptions, shutdown
│   ├── admin.ts          # Admin UI & API routes (/admin, /admin/login, /admin/logout, /admin/api/*)
│   ├── oauth.ts          # Self-hosted OAuth 2.1 + PKCE routes (/.well-known/*, /oauth/*)
│   ├── lib/
│   │   ├── crypto.ts     # ALL cryptographic & token helpers (scrypt, timingSafeEqual, HS256 JWT, SHA-256, random/UUID)
│   │   ├── utils.ts      # ALL shared general-purpose utilities (HTML/template, atomic JSON I/O, Zod formatting, HTTP/body parsers, masking/truncation)
│   │   ├── config.ts     # Environment variable parsing & AppConfig
│   │   ├── accounts.ts   # JSON-backed AccountStore (data/accounts.json) for API keys & OAuth clients
│   │   ├── auditLogs.ts  # Daily JSON query log store (data/logs/logs-YYYY-MM-DD.json) & CSV export
│   │   └── redis.ts      # Optional RedisCoordinator (ioredis) for Pub/Sub reload, DB status, OAuth codes, Admin sessions, cache
│   ├── db/
│   │   ├── index.ts      # DatabaseManager backed by data/databases.json (hot-reload, test connections, env provider filtering)
│   │   ├── logger.ts     # executeWithQueryLog wrapper + query log sink
│   │   ├── sql.ts        # Read-only MSSQL client & SQL validator
│   │   ├── mongo.ts      # Read-only MongoDB client & query/pipeline validator
│   │   └── pg.ts         # Read-only PostgreSQL client & SQL validator
│   └── mcp/
│       ├── index.ts      # Stateless Streamable HTTP /mcp route, Bearer auth, McpServer registration
│       ├── context.ts    # AsyncLocalStorage per-request auth & audit context
│       ├── mssql.ts      # mssql_* MCP tools
│       ├── mongodb.ts    # mongo_* MCP tools
│       └── pg.ts         # pg_* MCP tools
├── data/                 # Runtime JSON configs (git-ignored) + *.example.json + HTML templates
├── docs/                 # Architecture & feature plans
└── skill-templates/               # Reusable agent skill templates (hn-sql.md, hn-pg.md, hn-mongo.md)
```

### Placement Rules
1. **Crypto functions → `src/lib/crypto.ts`**:
   - Never import `node:crypto` directly in feature files (`admin.ts`, `oauth.ts`, `accounts.ts`, `redis.ts`, `db/logger.ts`, etc.) for hashing, signing, constant-time comparison, or random token/UUID generation. Put reusable crypto helpers in `src/lib/crypto.ts` and import from there.
2. **Common helpers → `src/lib/utils.ts`**:
   - Avoid duplicating HTML escaping, template loading/token replacement, atomic JSON file read/write, Zod issue formatting, Express `Cache-Control: no-store` headers, client IP extraction, secret masking, string truncation, or request body parsers across modules. Reuse or add them in `src/lib/utils.ts`.
3. **Core shared services → `src/lib/`**:
   - Cross-cutting modules (config, account store, Redis, IP filter, etc.) belong in `src/lib/`.
4. **Database logic → `src/db/`** and **MCP tool registrations → `src/mcp/`**:
   - Keep database drivers, query validators, and `executeWithQueryLog` wrappers in `src/db/`.
   - Keep MCP tool schemas, `readThroughCache` calls, and response formatting in `src/mcp/`.
5. **HTML templates → `data/*.html`** (or `public/` once modularized in v2):
   - Do **not** hardcode multi-line HTML pages inside TypeScript files. Load templates from disk and escape all dynamic interpolations with `escapeHtml`.

---

## 4. Security & Operational Rules
- **Strict read-only DB enforcement**:
  - Block all write/DDL/procedure/JS-execution operations across SQL Server, PostgreSQL, and MongoDB.
  - Enforce query row/document limits (100 rows/docs) and `allowedTables` / `allowedCollections` allowlists.
- **Secrets & sensitive files**:
  - Never expose or log real secrets from `.env`, `data/accounts.json`, or `data/databases.json`.
  - Keep `data/accounts.json` and `data/databases.json` git-ignored; always mirror schema changes in `data/accounts.example.json`, `data/databases.example.json`, and `.env.example`.
  - Always store OAuth `approvalPassword` values as salted `scrypt$...` hashes via `src/lib/crypto.ts` (never plaintext on disk) and omit them from Admin API responses.
  - Always write JSON store updates atomically via `writeJsonFileAtomically` (`*.tmp` + rename).
- **Multi-container & Redis resilience**:
  - `REDIS_URL` is optional; every Redis-backed feature must degrade cleanly when Redis is not configured.
  - `MCP_ALLOWED_PROVIDERS` (when unset) defers to `data/databases.json`; when set, restricts which provider pools open in that container.
  - Handle read-only `./data` mounts gracefully (log a warning rather than crashing if an auto-migration cannot write back to disk).
- **Admin UI safety**:
  - Zero external CDN dependencies (self-contained dark-theme HTML/CSS/JS).
  - Always populate dynamic values in the DOM with `textContent` (never `innerHTML` with untrusted data) to preserve XSS safety under CSP.
- **Skill templates (`skill-templates/*.md`)**:
  - Force provider tool prefixes using allowlist phrasing (*"Use only `<prefix>_*` tools... never fall back to tools with any other prefix"*) rather than listing other providers, so adding new providers never requires editing existing templates.

---

## 5. Adding a New Database Provider Checklist
When adding a new provider (e.g., MySQL):
1. Implement read-only client + query validator in `src/db/<provider>.ts` wrapped with `executeWithQueryLog`.
2. Wire schema, pool lifecycle, hot-reload, masking, and test connection in `src/db/index.ts`.
3. Register `<provider>_*` MCP tools in `src/mcp/<provider>.ts` and mount in `src/mcp/index.ts`.
4. Add provider alias to `MCP_ALLOWED_PROVIDERS` in `src/lib/config.ts` and `ALL_PROVIDERS` in `src/index.ts`.
5. Add Admin API routes in `src/admin.ts` and UI controls in `data/adminPage.html`.
6. Update `data/databases.example.json` and add a matching template in `skill-templates/hn-<provider>.md`.

---

## 6. Required Verification After Edits
- **TypeScript changes**: Run `npm run typecheck && npm run build` and verify exit code `0`.
- **Admin UI HTML/JS changes**: Extract and parse the inline `<script>` block via `node` (`new Function(...)`) to confirm zero JS syntax errors.
- **Store / Auth / API changes**: Run temporary-directory tests against `dist/` without mutating production secrets in `.env`, `data/accounts.json`, or `data/databases.json`.
