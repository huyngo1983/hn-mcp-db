# Implementation Plan: JSON-Based Account Management & Admin UI

## 1. Objective

1. **Replace `.env` account credentials** (`MCP_API_KEY`, `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `ADMIN_APPROVAL_PASSWORD`) with a structured JSON file at `data/accounts.json` (git-ignored) supporting two modes:
   - **API Keys** (`apiKeys[]`) — for direct Bearer token clients (Cursor, VS Code, Claude, scripts, `curl`).
   - **OAuth Clients** (`oauthClients[]`) — for OAuth 2.1 + PKCE clients, where **each OAuth client has its own `approvalPassword`** (so each user gets their own password without sharing an admin password).
2. **Fail-fast initialization**: Load and validate `data/accounts.json` at app init. If the file does not exist or is invalid, throw an error immediately before binding HTTP or connecting to databases.
3. **Externalize HTML templates**: Move the hardcoded OAuth approval page HTML out of `src/oauth.ts` into `data/approveAdminPage.html` (and similarly keep the Admin UI HTML in a template file rather than hardcoded in TypeScript).
4. **Add an Express Admin UI (`/admin`)**: Authenticated via a hardcoded `ADMIN_PASSWORD` in `.env`, allowing CRUD management of `apiKeys` and `oauthClients` with **atomic writes** to `data/accounts.json` and **instant in-memory hot-reload** (no server restart required).

---

## 2. File Layout, Git & Docker Strategy

| File | Tracked in Git? | Purpose |
| :--- | :---: | :--- |
| `data/accounts.json` | **No** (ignored) | Real runtime credentials (API keys & OAuth clients). |
| `data/accounts.json.tmp` | **No** (ignored) | Temporary file used during atomic writes. |
| `data/accounts.example.json` | **Yes** | Template with placeholder values for onboarding/setup. |
| `data/approveAdminPage.html` | **Yes** | External HTML template for the `/oauth/authorize` approval screen (replaces hardcoded HTML in `src/oauth.ts`). |
| `data/adminAccountsPage.html` | **Yes** | External HTML template for the `/admin` Account Management UI (login + dashboard). |
| `.gitignore` | **Yes** | Ignore `data/accounts.json` and `data/accounts.json.tmp` (keep `data/accounts.example.json` and `data/*.html` tracked). |
| `.dockerignore` | **Yes** | Exclude `data/accounts.json` and `data/accounts.json.tmp` so secrets are never baked into images. |
| `Dockerfile` | **Yes** | Copy `data/*.html` into `/app/data/` in the `runner` stage. |
| `docker-compose.yml` | **Yes** | Mount `./data:/app/data` (read-write so atomic rename works when saving via Admin UI). |

---

## 3. Schema for `data/accounts.json`

Validated on load and on every Admin UI write using **Zod** (already installed in `package.json`).

```json
{
  "apiKeys": [
    {
      "id": "cursor-local",
      "name": "Cursor Local Dev",
      "key": "replace-with-strong-random-api-key",
      "enabled": true,
      "expiresAt": null
    }
  ],
  "oauthClients": [
    {
      "clientId": "user-an",
      "clientSecret": "optional-secret-or-null",
      "name": "Nguyen Van An",
      "approvalPassword": "per-user-approval-password",
      "enabled": true,
      "redirectUris": [
        "https://gemini.google.com/callback"
      ],
      "scopes": ["mcp:read"]
    }
  ]
}
```

### Field Rules & Validations

- **`apiKeys`** (`ApiKeyAccount[]`, default `[]`):
  - `id` (`string`, required, unique): Safe identifier logged in audit logs (raw `key` is never logged).
  - `name` (`string`, required): Human-readable label.
  - `key` (`string`, required, unique, min length `16`): Secret Bearer token verified using constant-time SHA-256 + `crypto.timingSafeEqual`.
  - `enabled` (`boolean`, default `true`): Toggle access without deleting.
  - `expiresAt` (`string | null`, optional): ISO-8601 timestamp; rejected if expired.

- **`oauthClients`** (`OAuthClientAccount[]`, default `[]`):
  - `clientId` (`string`, required, unique): OAuth `client_id`.
  - `clientSecret` (`string | null`, optional):
    - Non-empty string → **Confidential client** (`/oauth/token` requires matching `client_secret` via form body or HTTP Basic Auth).
    - `null` or omitted → **Public PKCE client** (`token_endpoint_auth_method: 'none'`).
  - `name` (`string`, required): Display name shown on `data/approveAdminPage.html` and in audit logs.
  - `approvalPassword` (`string`, required, min length `6`): Per-client/per-user password verified on `POST /oauth/authorize` (constant-time comparison).
  - `enabled` (`boolean`, default `true`): Disabling immediately blocks `/oauth/authorize`, `/oauth/token`, token refresh, and existing OAuth access tokens on `/mcp`.
  - `redirectUris` (`string[]`, optional): If provided and non-empty, `/oauth/authorize` enforces an exact allowlist match (still requiring HTTPS or localhost). If empty/omitted, falls back to the HTTPS/localhost check.
  - `scopes` (`string[]`, optional, default `["mcp:read"]`): Allowed scopes for this client.

- **Startup Fail-Fast Rules**:
  1. Resolve `<cwd>/data/accounts.json` and `<cwd>/data/approveAdminPage.html` (and `<cwd>/data/adminAccountsPage.html` when Admin UI is enabled).
  2. If `data/accounts.json` does not exist → **throw explicit error** and abort startup.
  3. If JSON parsing, Zod schema validation, or uniqueness checks (duplicate `apiKeys[].id`, `apiKeys[].key`, or `oauthClients[].clientId`) fail → **throw explicit error** and abort startup.

---

## 4. `.env` Changes (Before vs After)

| Env Variable | Before | After |
| :--- | :--- | :--- |
| `MCP_API_KEY` | Required in `.env` | **Removed** → `data/accounts.json` (`apiKeys[]`) |
| `OAUTH_CLIENT_ID` | Optional in `.env` | **Removed** → `data/accounts.json` (`oauthClients[]`) |
| `OAUTH_CLIENT_SECRET` | Optional in `.env` | **Removed** → `data/accounts.json` (`oauthClients[]`) |
| `ADMIN_APPROVAL_PASSWORD` | Required in `.env` | **Removed** → per-client `approvalPassword` in `data/accounts.json` (`oauthClients[]`) |
| `ADMIN_PASSWORD` | — | **Added in `.env`** (hardcoded admin login password for `/admin` Management UI) |
| `ADMIN_UI_ENABLED` | — | **Optional in `.env`** (default `true`; set `false` to disable `/admin` routes) |
| `OAUTH_TOKEN_SECRET` | Required in `.env` | **Stays in `.env`** (server-level HMAC-SHA256 signing key for OAuth JWTs & Admin session cookies) |
| Server / DB / CORS configs | `.env` | **Unchanged** |

---

## 5. Phase 1: Core `data/accounts.json` & External Approval Template

### 5.1 New Module: `src/accounts.ts`
- Zod schemas: `ApiKeyAccountSchema`, `OAuthClientAccountSchema`, `AccountsDataSchema`.
- `AccountStore` class:
  - In-memory state backed by `data/accounts.json` with a write mutex/queue for safe concurrent updates from Admin UI.
  - Read/Verify methods (all secrets compared via constant-time `timingSafeEqual`):
    - `verifyApiKey(candidateKey: string): ApiKeyAccount | null`
    - `findOAuthClient(clientId: string): OAuthClientAccount | null`
    - `verifyOAuthClientSecret(client: OAuthClientAccount, candidateSecret: string): boolean`
    - `verifyOAuthApprovalPassword(client: OAuthClientAccount, candidatePassword: string): boolean`
    - `isRedirectUriAllowed(client: OAuthClientAccount, redirectUri: string): boolean`
    - `getSummary()` — safe enabled/total counts for startup logs (never exposes secrets).
  - Mutation methods (used by Phase 2 Admin UI):
    - `getAllAccounts()` (returns full structured data for authenticated admin; secrets masked by default in list responses unless explicitly requested or newly generated).
    - `createApiKey`, `updateApiKey`, `deleteApiKey`
    - `createOAuthClient`, `updateOAuthClient`, `deleteOAuthClient`
    - Every mutation re-validates with Zod, checks uniqueness, performs **atomic write** (`data/accounts.json.tmp` → `fs.renameSync` → `data/accounts.json`), and updates the in-memory state immediately.
- `loadAccountStore(filePath?: string): AccountStore` — synchronous startup loader; throws if file is missing or invalid.

### 5.2 External HTML Template: `data/approveAdminPage.html`
- Extract the full HTML/CSS template from `renderApprovalPage` in `src/oauth.ts` into `data/approveAdminPage.html`.
- Use safe placeholder tokens (e.g., `{{CLIENT_NAME}}`, `{{CLIENT_ID}}`, `{{SCOPE}}`, `{{REDIRECT_URI}}`, `{{STATE}}`, `{{CODE_CHALLENGE}}`, `{{CODE_CHALLENGE_METHOD}}`, `{{RESOURCE}}`, `{{RESPONSE_TYPE}}`, `{{ERROR_BLOCK}}`).
- Load template from `data/approveAdminPage.html` (verify existence at startup; throw error if missing).
- Always escape every dynamic value via `escapeHtml()` before substituting into the template to prevent XSS.
- Update page copy from "Admin Approval Password" to "Approval Password" (since each user now enters their own assigned password).

### 5.3 Update `src/config.ts`
- Remove `mcpApiKey`, `oauth.adminApprovalPassword`, `oauth.clientId`, and `oauth.clientSecret`.
- Add `admin: { enabled: boolean; password?: string }` (if `admin.enabled` is `true`, require `ADMIN_PASSWORD` from `.env`).

### 5.4 Update `src/mcp/context.ts`
- Extend `McpAuthInfo` with `accountId: string` and `accountName: string` (plus optional `clientId?: string`).
- Update `logMcpToolCall(...)` to log `accountId` and `accountName` on every MCP tool call.

### 5.5 Update `src/mcp/index.ts`
- Pass `accountStore` into `registerMcpRoutes(app, config, clients, accountStore)`.
- In `authenticateMcpRequest`:
  - **(a) API Key**: Verify via `accountStore.verifyApiKey(token)`. Attach `{ authType: 'api_key', accountId: account.id, accountName: account.name }`.
  - **(b) OAuth Bearer Token**: Verify signature/expiry via `verifyAccessToken(token, config.oauth)`, then confirm `accountStore.findOAuthClient(oauthPayload.client_id)` is still present and `enabled`. Attach `{ authType: 'oauth', accountId: client.clientId, accountName: client.name, clientId: client.clientId }`.

### 5.6 Update `src/oauth.ts`
- Pass `accountStore` into `registerOAuthRoutes(app, config.oauth, accountStore)`.
- **`GET /oauth/authorize` & `POST /oauth/authorize`**:
  - Look up `client` via `accountStore.findOAuthClient(params.clientId)`; reject unknown/disabled clients (`400 invalid_request`).
  - Validate `redirectUri` via `accountStore.isRedirectUriAllowed(client, params.redirectUri)`.
  - Render `data/approveAdminPage.html` showing `client.name` and `client.clientId`.
  - On `POST`, verify `submittedPassword` against `client.approvalPassword` via `accountStore.verifyOAuthApprovalPassword(client, submittedPassword)`.
- **`POST /oauth/token`**:
  - Look up `client` via `accountStore.findOAuthClient(clientId)` for both `authorization_code` and `refresh_token` grants; reject if missing or disabled (`401 invalid_client`).
  - If `client.clientSecret` is configured, require and verify `clientSecret` in constant time (`401 invalid_client` if missing/wrong).
- **`POST /oauth/register`**:
  - Disable dynamic client registration (return `403 registration_not_supported` and remove `registration_endpoint` from `/.well-known/oauth-authorization-server`), enforcing that only clients defined in `data/accounts.json` are accepted.

### 5.7 Update `src/index.ts`
- Call `loadAccountStore()` immediately after `loadConfig()` (fail fast before DB pools or Express startup).
- Pass `accountStore` to `registerOAuthRoutes`, `registerMcpRoutes`, and (Phase 2) `registerAdminRoutes`.
- Print safe account summary at startup.

---

## 6. Phase 2: Express Admin UI (`/admin`)

### 6.1 New Module: `src/admin.ts` + Template `data/adminAccountsPage.html`
- **Authentication**:
  - `GET /admin` — serves `data/adminAccountsPage.html` (shows Login view if no valid session cookie, or Management Dashboard if authenticated).
  - `POST /admin/login` — compares submitted password against `config.admin.password` (`ADMIN_PASSWORD` from `.env`) using `timingSafeEqualString`. Includes simple in-memory IP rate limiting (e.g., max 5 failed attempts per 15 minutes).
  - On success, sets an `HttpOnly`, `SameSite=Strict`, `Path=/admin` (+ `Secure` when `PUBLIC_URL` is `https://`) session cookie signed with HMAC-SHA256 (`config.oauth.tokenSecret`, TTL e.g. 4 hours).
  - `POST /admin/logout` — clears the session cookie.
- **Protected REST APIs** (all require valid Admin session cookie, returning `401` otherwise):
  - `GET /admin/api/accounts` — returns `apiKeys` and `oauthClients` (with `key`, `clientSecret`, and `approvalPassword` masked by default, plus boolean flags indicating if secret is set).
  - `POST /admin/api/api-keys` — create new API key (optionally auto-generates 32-byte hex key on server and returns full key once in response).
  - `PATCH /admin/api/api-keys/:id` — update `name`, `enabled`, `expiresAt`, or rotate `key`.
  - `DELETE /admin/api/api-keys/:id` — delete API key.
  - `POST /admin/api/oauth-clients` — create new OAuth client (`clientId`, `name`, `approvalPassword`, optional `clientSecret` or auto-generate, `redirectUris`, `scopes`, `enabled`).
  - `PATCH /admin/api/oauth-clients/:clientId` — update fields, toggle `enabled`, rotate `clientSecret` or `approvalPassword`.
  - `DELETE /admin/api/oauth-clients/:clientId` — delete OAuth client.
- **Admin UI (`data/adminAccountsPage.html`)**:
  - Clean dark-themed single-page HTML/CSS/JS (matching the existing `approveAdminPage.html` visual style, zero external CDN dependencies).
  - Login card → Dashboard with two tabs: **API Keys** and **OAuth Clients**.
  - Features: Create/Edit modal, 1-click **Generate Random Key/Secret**, **Copy to clipboard**, quick **Enable/Disable** toggle switch, **Delete** with confirmation, and live status toast notifications.
  - Strict CSP header (`default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'`).

---

## 7. Verification Plan

1. **Typecheck & Build**: `npm run typecheck && npm run build`.
2. **Startup Fail-Fast Checks**:
   - Missing `data/accounts.json` → throws clear error and exits.
   - Missing `data/approveAdminPage.html` → throws clear error and exits.
   - Invalid JSON / schema error / duplicate `id`, `key`, or `clientId` → throws clear error and exits.
3. **API Key Auth Checks**:
   - Valid enabled key → `200 OK` on `POST /mcp`, audit log prints `accountId` & `accountName`.
   - Disabled / expired / wrong key → `401`.
4. **OAuth Flow & External Template Checks**:
   - `GET /oauth/authorize` renders `data/approveAdminPage.html` with escaped client name & ID.
   - Wrong `approvalPassword` (or another client's password) → `401` on `POST /oauth/authorize`.
   - Correct per-client `approvalPassword` → issues `code` → `/oauth/token` validates PKCE + optional `clientSecret` → issues JWT → `POST /mcp` succeeds.
   - Disabling client in `accounts.json` immediately rejects `/oauth/authorize`, `/oauth/token`, and `/mcp`.
5. **Admin UI Checks**:
   - Unauthenticated `/admin/api/accounts` → `401`.
   - Wrong `ADMIN_PASSWORD` → `401` (and rate-limited after repeated failures).
   - Valid login → cookie set → create/toggle/delete API key & OAuth client → verify `data/accounts.json` updated atomically AND new/disabled account takes effect immediately on `/mcp` without restarting server.
