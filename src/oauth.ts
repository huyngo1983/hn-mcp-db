import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response } from 'express';
import {
  isValidRedirectUri,
  timingSafeEqualString,
  type AccountStore,
  type OAuthClientAccount,
} from './accounts.js';
import type { RedisCoordinator } from './redis.js';

export { timingSafeEqualString };

export interface OAuthConfig {
  /** Public HTTPS base URL of this server, without trailing slash (e.g. https://mcp.example.com). */
  publicUrl: string;
  /** Secret used to sign and verify access/refresh tokens with HMAC-SHA256. */
  tokenSecret: string;
}

export type OAuthTokenType = 'access' | 'refresh';

export interface OAuthTokenPayload {
  iss: string;
  aud: string;
  sub: string;
  client_id: string;
  scope: string;
  type: OAuthTokenType;
  iat: number;
  exp: number;
  jti: string;
}

export interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  scope: string;
  resource: string;
  expiresAt: number;
}

interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string;
  responseType: string;
}

const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
const REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SCOPE = 'mcp:read';
const SUPPORTED_SCOPES = ['mcp:read'];

const JWT_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  'utf8',
).toString('base64url');

function signToken(payload: OAuthTokenPayload, secret: string): string {
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return `${signingInput}.${signature}`;
}

export function verifyOAuthToken(
  token: string,
  expectedType: OAuthTokenType,
  config: Pick<OAuthConfig, 'tokenSecret' | 'publicUrl'>,
): OAuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) {
    return null;
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  if (!headerB64 || !payloadB64 || !signatureB64) {
    return null;
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', config.tokenSecret)
    .update(signingInput, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualString(signatureB64, expectedSig)) {
    return null;
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { alg?: unknown; typ?: unknown };
    if (header.alg !== 'HS256') {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<OAuthTokenPayload>;

    if (
      payload.type !== expectedType ||
      payload.iss !== config.publicUrl ||
      typeof payload.exp !== 'number' ||
      typeof payload.iat !== 'number' ||
      typeof payload.client_id !== 'string' ||
      typeof payload.sub !== 'string' ||
      typeof payload.scope !== 'string' ||
      typeof payload.aud !== 'string' ||
      typeof payload.jti !== 'string'
    ) {
      return null;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (payload.exp <= nowSeconds) {
      return null;
    }

    return payload as OAuthTokenPayload;
  } catch {
    return null;
  }
}

export function verifyAccessToken(
  token: string,
  config: Pick<OAuthConfig, 'tokenSecret' | 'publicUrl'>,
): OAuthTokenPayload | null {
  return verifyOAuthToken(token, 'access', config);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function asString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return '';
}

function extractClientCredentials(req: Request): { clientId: string; clientSecret: string } {
  let clientId = asString(req.body?.client_id).trim();
  let clientSecret = asString(req.body?.client_secret);

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Basic ')) {
    const encoded = authHeader.slice(6).trim();
    try {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const separatorIdx = decoded.indexOf(':');
      if (separatorIdx !== -1) {
        const basicId = decodeURIComponent(decoded.slice(0, separatorIdx));
        const basicSecret = decodeURIComponent(decoded.slice(separatorIdx + 1));
        if (!clientId) {
          clientId = basicId;
        }
        if (!clientSecret) {
          clientSecret = basicSecret;
        }
      }
    } catch {
      // Ignore malformed Basic auth header; downstream validation will reject if required.
    }
  }

  return { clientId, clientSecret };
}

export function loadApprovalPageTemplate(
  filePath = path.resolve(process.cwd(), 'data', 'oauthApprovedPage.html'),
): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Approval page HTML template not found at "${filePath}".`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function replaceTemplateToken(template: string, token: string, value: string): string {
  return template.split(token).join(value);
}

function renderApprovalPage(
  template: string,
  params: AuthorizeParams,
  clientName: string,
  errorMessage?: string,
): string {
  const errorBlock = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : '';

  let html = template;
  html = replaceTemplateToken(html, '{{CLIENT_NAME}}', escapeHtml(clientName));
  html = replaceTemplateToken(html, '{{CLIENT_ID}}', escapeHtml(params.clientId));
  html = replaceTemplateToken(html, '{{SCOPE}}', escapeHtml(params.scope || DEFAULT_SCOPE));
  html = replaceTemplateToken(html, '{{REDIRECT_URI}}', escapeHtml(params.redirectUri));
  html = replaceTemplateToken(html, '{{STATE}}', escapeHtml(params.state));
  html = replaceTemplateToken(html, '{{CODE_CHALLENGE}}', escapeHtml(params.codeChallenge));
  html = replaceTemplateToken(html, '{{CODE_CHALLENGE_METHOD}}', escapeHtml(params.codeChallengeMethod));
  html = replaceTemplateToken(html, '{{RESOURCE}}', escapeHtml(params.resource));
  html = replaceTemplateToken(html, '{{RESPONSE_TYPE}}', escapeHtml(params.responseType || 'code'));
  html = replaceTemplateToken(html, '{{ERROR_BLOCK}}', errorBlock);
  return html;
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function sendOAuthError(
  res: Response,
  status: number,
  error: string,
  errorDescription: string,
): void {
  setNoStoreHeaders(res);
  res.status(status).json({
    error,
    error_description: errorDescription,
  });
}

function issueTokens(
  config: OAuthConfig,
  clientId: string,
  scope: string,
  resource: string,
): {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
} {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const audience = resource || `${config.publicUrl}/mcp`;

  const accessPayload: OAuthTokenPayload = {
    iss: config.publicUrl,
    aud: audience,
    sub: 'mcp-admin',
    client_id: clientId,
    scope,
    type: 'access',
    iat: nowSeconds,
    exp: nowSeconds + ACCESS_TOKEN_TTL_SECONDS,
    jti: crypto.randomUUID(),
  };

  const refreshPayload: OAuthTokenPayload = {
    iss: config.publicUrl,
    aud: audience,
    sub: 'mcp-admin',
    client_id: clientId,
    scope,
    type: 'refresh',
    iat: nowSeconds,
    exp: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
    jti: crypto.randomUUID(),
  };

  return {
    access_token: signToken(accessPayload, config.tokenSecret),
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: signToken(refreshPayload, config.tokenSecret),
    scope,
  };
}

function validateRequestedScopes(requestedScope: string, allowedScopes: string[]): string | null {
  const scopes = requestedScope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const s of scopes) {
    if (!allowedScopes.includes(s)) {
      return `Requested scope "${s}" is not permitted for this client.`;
    }
  }
  return null;
}

export function registerOAuthRoutes(
  app: Express,
  config: OAuthConfig,
  accountStore: AccountStore,
  approvalPageTemplate?: string,
  redis?: RedisCoordinator,
): void {
  const template = approvalPageTemplate ?? loadApprovalPageTemplate();
  const authorizationCodes = new Map<string, AuthorizationCodeRecord>();

  const pruneExpiredCodes = (): void => {
    const now = Date.now();
    for (const [code, record] of authorizationCodes.entries()) {
      if (record.expiresAt <= now) {
        authorizationCodes.delete(code);
      }
    }
  };

  const validateAuthorizeRequest = (
    params: AuthorizeParams,
    rawScope: string,
  ): { error?: { code: string; description: string }; client?: OAuthClientAccount; resolvedScope?: string } => {
    if (params.responseType && params.responseType !== 'code') {
      return { error: { code: 'invalid_request', description: 'Unsupported response_type. Only "code" is supported.' } };
    }
    if (!params.clientId) {
      return { error: { code: 'invalid_request', description: 'Missing required parameter: client_id.' } };
    }
    const client = accountStore.findOAuthClient(params.clientId);
    if (!client) {
      return { error: { code: 'invalid_request', description: 'Unknown or disabled client_id.' } };
    }
    if (!params.redirectUri || !accountStore.isRedirectUriAllowed(client, params.redirectUri)) {
      return {
        error: {
          code: 'invalid_request',
          description: 'Missing or unauthorized redirect_uri (must be HTTPS or localhost and allowed for this client).',
        },
      };
    }
    if (!params.codeChallenge) {
      return { error: { code: 'invalid_request', description: 'Missing required PKCE parameter: code_challenge.' } };
    }
    if (params.codeChallengeMethod !== 'S256') {
      return {
        error: {
          code: 'invalid_request',
          description: 'Unsupported code_challenge_method. Only "S256" is supported.',
        },
      };
    }

    const resolvedScope = rawScope || client.scopes.join(' ') || DEFAULT_SCOPE;
    const scopeError = validateRequestedScopes(resolvedScope, client.scopes);
    if (scopeError) {
      return { error: { code: 'invalid_scope', description: scopeError } };
    }

    return { client, resolvedScope };
  };

  // 1. RFC 9728 Protected Resource Metadata (+ /mcp path-specific alias)
  const protectedResourceMetadataHandler = (_req: Request, res: Response): void => {
    res.json({
      resource: `${config.publicUrl}/mcp`,
      authorization_servers: [config.publicUrl],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ['header'],
    });
  };

  app.get('/.well-known/oauth-protected-resource', protectedResourceMetadataHandler);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResourceMetadataHandler);

  // 2. RFC 8414 OAuth Authorization Server Metadata (DCR disabled; clients managed in accounts.json)
  app.get('/.well-known/oauth-authorization-server', (_req: Request, res: Response) => {
    res.json({
      issuer: config.publicUrl,
      authorization_endpoint: `${config.publicUrl}/oauth/authorize`,
      token_endpoint: `${config.publicUrl}/oauth/token`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: SUPPORTED_SCOPES,
    });
  });

  // 3a. Authorization Consent Screen (GET)
  app.get('/oauth/authorize', (req: Request, res: Response) => {
    const rawScope = asString(req.query.scope).trim();
    const params: AuthorizeParams = {
      clientId: asString(req.query.client_id).trim(),
      redirectUri: asString(req.query.redirect_uri).trim(),
      state: asString(req.query.state),
      codeChallenge: asString(req.query.code_challenge).trim(),
      codeChallengeMethod: asString(req.query.code_challenge_method).trim() || 'S256',
      scope: rawScope || DEFAULT_SCOPE,
      resource: asString(req.query.resource).trim() || `${config.publicUrl}/mcp`,
      responseType: asString(req.query.response_type).trim() || 'code',
    };

    const validation = validateAuthorizeRequest(params, rawScope);
    if (validation.error || !validation.client || !validation.resolvedScope) {
      const err = validation.error ?? { code: 'invalid_request', description: 'Invalid authorization request.' };
      sendOAuthError(res, 400, err.code, err.description);
      return;
    }

    params.scope = validation.resolvedScope;
    setNoStoreHeaders(res);
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
    res.status(200).type('html').send(renderApprovalPage(template, params, validation.client.name));
  });

  // 3b. Authorization Decision Processing (POST)
  app.post('/oauth/authorize', async (req: Request, res: Response) => {
    const rawScope = asString(req.body?.scope).trim();
    const params: AuthorizeParams = {
      clientId: asString(req.body?.client_id).trim(),
      redirectUri: asString(req.body?.redirect_uri).trim(),
      state: asString(req.body?.state),
      codeChallenge: asString(req.body?.code_challenge).trim(),
      codeChallengeMethod: asString(req.body?.code_challenge_method).trim() || 'S256',
      scope: rawScope || DEFAULT_SCOPE,
      resource: asString(req.body?.resource).trim() || `${config.publicUrl}/mcp`,
      responseType: asString(req.body?.response_type).trim() || 'code',
    };

    const validation = validateAuthorizeRequest(params, rawScope);
    if (validation.error || !validation.client || !validation.resolvedScope) {
      const err = validation.error ?? { code: 'invalid_request', description: 'Invalid authorization request.' };
      sendOAuthError(res, 400, err.code, err.description);
      return;
    }

    const client = validation.client;
    params.scope = validation.resolvedScope;

    const decision = asString(req.body?.decision).trim();
    if (decision === 'deny') {
      const denyUrl = new URL(params.redirectUri);
      denyUrl.searchParams.set('error', 'access_denied');
      denyUrl.searchParams.set('error_description', 'User denied access request.');
      if (params.state) {
        denyUrl.searchParams.set('state', params.state);
      }
      setNoStoreHeaders(res);
      res.redirect(302, denyUrl.toString());
      return;
    }

    const submittedPassword = asString(req.body?.password);
    if (!accountStore.verifyOAuthApprovalPassword(client, submittedPassword)) {
      setNoStoreHeaders(res);
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
      res
        .status(401)
        .type('html')
        .send(renderApprovalPage(template, params, client.name, 'Invalid approval password. Please try again.'));
      return;
    }

    pruneExpiredCodes();

    const code = crypto.randomBytes(32).toString('base64url');
    const record: AuthorizationCodeRecord = {
      code,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      codeChallengeMethod: 'S256',
      scope: params.scope,
      resource: params.resource || `${config.publicUrl}/mcp`,
      expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    };

    if (redis) {
      await redis.saveAuthCode(code, record, Math.floor(AUTH_CODE_TTL_MS / 1000));
    } else {
      authorizationCodes.set(code, record);
    }

    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (params.state) {
      redirectUrl.searchParams.set('state', params.state);
    }

    setNoStoreHeaders(res);
    res.redirect(302, redirectUrl.toString());
  });

  // 4. OAuth Token Endpoint (authorization_code + refresh_token)
  app.post('/oauth/token', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);

    const grantType = asString(req.body?.grant_type).trim();
    const { clientId, clientSecret } = extractClientCredentials(req);

    if (grantType === 'authorization_code') {
      const code = asString(req.body?.code).trim();
      const codeVerifier = asString(req.body?.code_verifier).trim();
      const redirectUri = asString(req.body?.redirect_uri).trim();

      if (!code || !codeVerifier || !redirectUri) {
        sendOAuthError(
          res,
          400,
          'invalid_request',
          'Parameters code, code_verifier, and redirect_uri are required.',
        );
        return;
      }

      pruneExpiredCodes();
      let record: AuthorizationCodeRecord | null | undefined;
      if (redis) {
        record = await redis.consumeAuthCode(code);
      } else {
        record = authorizationCodes.get(code);
        // Single-use code: remove immediately upon lookup.
        authorizationCodes.delete(code);
      }

      if (!record || record.expiresAt <= Date.now()) {
        sendOAuthError(res, 400, 'invalid_grant', 'Authorization code is invalid or expired.');
        return;
      }

      const client = accountStore.findOAuthClient(record.clientId);
      if (!client) {
        sendOAuthError(res, 401, 'invalid_client', 'Client is unknown or disabled.');
        return;
      }

      if (clientId && !timingSafeEqualString(clientId, record.clientId)) {
        sendOAuthError(res, 400, 'invalid_grant', 'client_id does not match authorization request.');
        return;
      }

      if (client.clientSecret && !accountStore.verifyOAuthClientSecret(client, clientSecret)) {
        sendOAuthError(res, 401, 'invalid_client', 'Invalid or missing client_secret.');
        return;
      }

      if (record.redirectUri !== redirectUri) {
        sendOAuthError(res, 400, 'invalid_grant', 'redirect_uri does not match authorization request.');
        return;
      }

      const computedChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'ascii')
        .digest('base64url');

      if (!timingSafeEqualString(computedChallenge, record.codeChallenge)) {
        sendOAuthError(res, 400, 'invalid_grant', 'PKCE code_verifier verification failed.');
        return;
      }

      const tokenResponse = issueTokens(config, record.clientId, record.scope, record.resource);
      res.status(200).json(tokenResponse);
      return;
    }

    if (grantType === 'refresh_token') {
      const refreshToken = asString(req.body?.refresh_token).trim();
      if (!refreshToken) {
        sendOAuthError(res, 400, 'invalid_request', 'Missing refresh_token.');
        return;
      }

      const payload = verifyOAuthToken(refreshToken, 'refresh', config);
      if (!payload) {
        sendOAuthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired.');
        return;
      }

      const client = accountStore.findOAuthClient(payload.client_id);
      if (!client) {
        sendOAuthError(res, 401, 'invalid_client', 'Client is unknown or disabled.');
        return;
      }

      if (clientId && !timingSafeEqualString(clientId, payload.client_id)) {
        sendOAuthError(res, 400, 'invalid_grant', 'client_id does not match refresh token.');
        return;
      }

      if (client.clientSecret && !accountStore.verifyOAuthClientSecret(client, clientSecret)) {
        sendOAuthError(res, 401, 'invalid_client', 'Invalid or missing client_secret.');
        return;
      }

      const requestedScope =
        asString(req.body?.scope).trim() || payload.scope || client.scopes.join(' ') || DEFAULT_SCOPE;
      const scopeError = validateRequestedScopes(requestedScope, client.scopes);
      if (scopeError) {
        sendOAuthError(res, 400, 'invalid_scope', scopeError);
        return;
      }

      const tokenResponse = issueTokens(config, payload.client_id, requestedScope, payload.aud);
      res.status(200).json(tokenResponse);
      return;
    }

    sendOAuthError(
      res,
      400,
      'unsupported_grant_type',
      'Supported grant types are authorization_code and refresh_token.',
    );
  });

  // 5. Dynamic Client Registration disabled (strict JSON-managed clients)
  app.post('/oauth/register', (_req: Request, res: Response) => {
    sendOAuthError(
      res,
      403,
      'registration_not_supported',
      'Dynamic client registration is disabled. Manage OAuth clients in data/accounts.json or via /admin.',
    );
  });
}
