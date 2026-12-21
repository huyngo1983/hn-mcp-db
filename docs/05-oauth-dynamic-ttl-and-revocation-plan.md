# Dynamic `iat`-Based OAuth Token Expiration & Per-Client Revocation Plan

## 1. Motivation
Previously, OAuth access and refresh JWTs embedded a fixed `exp` claim (`iat + ttl`), and verification rejected tokens solely based on `jwt.exp`. That had three limitations:
1. Changing a client's TTL in `data/accounts.json` or `/admin` did not affect already-issued tokens.
2. There was no clean "never expires" option (`0`) for long-lived integrations.
3. Invalidating a leaked token for a single client required disabling the entire client or rotating `OAUTH_TOKEN_SECRET` (which affects every client).

## 2. Schema Changes (`data/accounts.json`)
Each entry in `oauthClients[]` supports:

```json
{
  "accessTokenTtlSeconds": 3600,
  "refreshTokenTtlSeconds": 2592000,
  "tokenVersion": 1,
  "tokensRevokedAt": null
}
```

- `accessTokenTtlSeconds`: integer, `0` (never expires) or `60`–`2592000` (30 days). Default: `3600`.
- `refreshTokenTtlSeconds`: integer, `0` (never expires) or `300`–`31536000` (365 days). Default: `2592000`.
- `null` in hand-edited JSON is preprocessed to `0` (canonical stored value is `0`).
- Cross-field validation (`superRefine`):
  - `refreshTokenTtlSeconds === 0` is valid with any valid `accessTokenTtlSeconds`.
  - `accessTokenTtlSeconds === 0` requires `refreshTokenTtlSeconds === 0`.
  - Otherwise, `refreshTokenTtlSeconds >= accessTokenTtlSeconds`.
- `tokenVersion`: positive integer (default `1`). Incremented on each revocation.
- `tokensRevokedAt`: ISO-8601 timestamp string or `null` (default `null`). Displayed in the Admin UI.

## 3. Token Signing & Verification
- **Signing (`issueTokens` in `src/oauth.ts`)**:
  - Embed `iat` and `ver: client.tokenVersion` in access & refresh JWTs.
  - Omit `exp` from newly issued JWTs.
  - In the `POST /oauth/token` JSON response, include `expires_in: accessTtlSeconds` only when `accessTtlSeconds > 0`; omit `expires_in` when `0` (valid per RFC 6749 §5.1).
- **Verification (`verifyOAuthToken` + `evaluateOAuthTokenForClient` in `src/oauth.ts`)**:
  - `verifyOAuthToken()` verifies the HS256 signature, issuer, token type, required claims, finite `iat`, and optional integer `ver >= 1`. It **ignores `payload.exp`**, keeping legacy tokens valid under dynamic rules.
  - `evaluateOAuthTokenForClient(payload, client, nowSeconds)` is shared by `/mcp` and `/oauth/token`:
    1. Reject as `revoked` if `(payload.ver ?? 1) !== client.tokenVersion`.
    2. Look up the live TTL (`accessTokenTtlSeconds` for access tokens, `refreshTokenTtlSeconds` for refresh tokens).
    3. If `ttl > 0 && nowSeconds >= payload.iat + ttl`, reject as `expired`.
    4. Otherwise, return `{ valid: true }`.
- **Why `tokenVersion` over timestamp comparison**:
  - Immune to same-second clock races (revoke + immediate re-login within the same second).
  - Automatically invalidates legacy JWTs that lack a `ver` claim.

## 4. Compatibility & Revocation Notes
- **External OAuth clients**: Clients like Gemini Web App or SDK token managers may expect a numeric `expires_in` on access tokens. For maximum compatibility with non-expiring sessions, keep `accessTokenTtlSeconds` finite (e.g. `3600` or `86400`) and set `refreshTokenTtlSeconds: 0`. Use `accessTokenTtlSeconds: 0` only when the client handles omitted `expires_in`.
- **Immediate retroactive updates**: Tightening or relaxing TTLs in `/admin` takes effect immediately on already-issued tokens.
- **Disabling/deleting a client** continues to revoke access immediately on every `/mcp` and `/oauth/token` call.

## 5. Admin API & UI
- **API (`src/admin.ts`)**: `POST /admin/api/oauth-clients/:clientId/revoke-tokens` (session-protected) calls `accountStore.revokeOAuthClientTokens(clientId)`, increments `tokenVersion`, records `tokensRevokedAt`, persists atomically, triggers Redis `accounts` reload, and returns `200 { client }`.
- **UI (`public/admin/index.html`, `public/admin/js/accounts.js`)**:
  - Allow `min="0"` for `#ocAccessTokenTtl` and `#ocRefreshTokenTtl` with hints documenting `0 = never expires`.
  - Display `Never` in the OAuth Clients table TTL summary when a TTL is `0` (checking `typeof === 'number'`, never truthiness).
  - Add a **Revoke Tokens** button per OAuth client row.
  - Show `Token vN` and `Last revoked` (when present) inside the client's expanded details header.

## 6. Multi-Container Sync
When `REDIS_URL` is enabled, `AccountStore` calls `notifyChange()` after any TTL edit or token revocation, broadcasting a Redis Pub/Sub `scope: "accounts"` reload event so all containers pick up the updated TTLs and `tokenVersion` immediately.
