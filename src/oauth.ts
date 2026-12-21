import path from 'node:path';
import type { Express, Request, Response } from 'express';
import {
  DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
  isValidRedirectUri,
  type AccountStore,
  type OAuthClientAccount,
} from './lib/accounts.js';
import {
  generateRandomBase64Url,
  generateUuid,
  sha256Base64Url,
  signHs256Jwt,
  timingSafeEqualString,
  verifyHs256Jwt,
} from './lib/crypto.js';
import { isIpAllowed } from './lib/ipFilter.js';
import type { RedisCoordinator } from './lib/redis.js';
import {
  asString,
  escapeHtml,
  getClientIp,
  loadTextFileOrThrow,
  replaceTemplateToken,
  setNoStoreHeaders,
} from './lib/utils.js';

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
  exp?: number;
  ver?: number;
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

const AUTH_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_SCOPE = 'mcp:read';
const SUPPORTED_SCOPES = ['mcp:read'];

export function verifyOAuthToken(
  token: string,
  expectedType: OAuthTokenType,
  config: Pick<OAuthConfig, 'tokenSecret' | 'publicUrl'>,
): OAuthTokenPayload | null {
  const payload = verifyHs256Jwt<Partial<OAuthTokenPayload>>(token, config.tokenSecret);
  if (!payload) {
    return null;
  }

  if (
    payload.type !== expectedType ||
    payload.iss !== config.publicUrl ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    typeof payload.client_id !== 'string' ||
    typeof payload.sub !== 'string' ||
    typeof payload.scope !== 'string' ||
    typeof payload.aud !== 'string' ||
    typeof payload.jti !== 'string'
  ) {
    return null;
  }

  if (
    payload.ver !== undefined &&
    (typeof payload.ver !== 'number' || !Number.isInteger(payload.ver) || payload.ver < 1)
  ) {
    return null;
  }

  return payload as OAuthTokenPayload;
}

/**
 * Evaluates a verified OAuth token against the live client's tokenVersion and TTL settings.
 * Ignores jwt.exp so TTL updates (including 0 = never expires) and revocations apply immediately.
 */
export function evaluateOAuthTokenForClient(
  payload: OAuthTokenPayload,
  client: Pick<OAuthClientAccount, 'tokenVersion' | 'accessTokenTtlSeconds' | 'refreshTokenTtlSeconds'>,
  nowSeconds = Math.floor(Date.now() / 1000),
): { valid: true } | { valid: false; reason: 'revoked' | 'expired' } {
  const tokenVer = typeof payload.ver === 'number' ? payload.ver : 1;
  if (tokenVer !== client.tokenVersion) {
    return { valid: false, reason: 'revoked' };
  }

  const ttlSeconds =
    payload.type === 'access' ? client.accessTokenTtlSeconds : client.refreshTokenTtlSeconds;
  if (ttlSeconds > 0 && nowSeconds >= payload.iat + ttlSeconds) {
    return { valid: false, reason: 'expired' };
  }

  return { valid: true };
}

export function verifyAccessToken(
  token: string,
  config: Pick<OAuthConfig, 'tokenSecret' | 'publicUrl'>,
): OAuthTokenPayload | null {
  return verifyOAuthToken(token, 'access', config);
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
  return loadTextFileOrThrow(filePath, `Approval page HTML template not found at "${filePath}".`);
}

// Note: Omit `form-action` intentionally — Chromium enforces `form-action` across
// multi-hop OAuth 302 redirect chains (e.g. oauth-redirect.googleusercontent.com -> gemini.google.com).
// `form-action` does not fall back to `default-src`, so scripts/frames/fetches remain blocked.
const AUTHORIZE_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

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
  options?: {
    accessTokenTtlSeconds?: number;
    tokenVersion?: number;
  },
): {
  access_token: string;
  token_type: 'Bearer';
  expires_in?: number;
  refresh_token: string;
  scope: string;
} {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const audience = resource || `${config.publicUrl}/mcp`;
  const accessTtlSeconds = options?.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
  const tokenVersion = options?.tokenVersion ?? 1;

  const accessPayload: OAuthTokenPayload = {
    iss: config.publicUrl,
    aud: audience,
    sub: 'mcp-admin',
    client_id: clientId,
    scope,
    type: 'access',
    iat: nowSeconds,
    ver: tokenVersion,
    jti: generateUuid(),
  };

  const refreshPayload: OAuthTokenPayload = {
    iss: config.publicUrl,
    aud: audience,
    sub: 'mcp-admin',
    client_id: clientId,
    scope,
    type: 'refresh',
    iat: nowSeconds,
    ver: tokenVersion,
    jti: generateUuid(),
  };

  return {
    access_token: signHs256Jwt(accessPayload, config.tokenSecret),
    token_type: 'Bearer',
    ...(accessTtlSeconds > 0 ? { expires_in: accessTtlSeconds } : {}),
    refresh_token: signHs256Jwt(refreshPayload, config.tokenSecret),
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

function extractRequestDomain(req: Request, fallbackPublicUrl: string): string {
  const forwardedHost = req.get('x-forwarded-host');
  if (forwardedHost) {
    const firstHost = forwardedHost.split(',')[0]?.trim();
    if (firstHost) {
      return firstHost;
    }
  }
  const host = req.get('host')?.trim();
  if (host) {
    return host;
  }
  try {
    return new URL(fallbackPublicUrl).host;
  } catch {
    return '';
  }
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

  const recordClientAuthLog = async (
    req: Request,
    clientId: string,
    details: {
      event: 'authorize' | 'token' | 'refresh';
      status: 'ok' | 'denied' | 'failed';
      redirectUri?: string;
      scope?: string;
      reason?: string;
    },
  ): Promise<void> => {
    await accountStore.recordOAuthClientAuthLog(clientId, {
      ...details,
      ip: getClientIp(req),
      domain: extractRequestDomain(req, config.publicUrl),
      userAgent: req.get('user-agent') || 'unknown',
    });
  };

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
    res.setHeader('Content-Security-Policy', AUTHORIZE_PAGE_CSP);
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
      await recordClientAuthLog(req, client.clientId, {
        event: 'authorize',
        status: 'denied',
        redirectUri: params.redirectUri,
        scope: params.scope,
        reason: 'User denied access',
      });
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
      await recordClientAuthLog(req, client.clientId, {
        event: 'authorize',
        status: 'failed',
        redirectUri: params.redirectUri,
        scope: params.scope,
        reason: 'Invalid approval password',
      });
      setNoStoreHeaders(res);
      res.setHeader('Content-Security-Policy', AUTHORIZE_PAGE_CSP);
      res
        .status(401)
        .type('html')
        .send(renderApprovalPage(template, params, client.name, 'Invalid approval password. Please try again.'));
      return;
    }

    pruneExpiredCodes();

    const code = generateRandomBase64Url(32);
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

    await recordClientAuthLog(req, client.clientId, {
      event: 'authorize',
      status: 'ok',
      redirectUri: params.redirectUri,
      scope: params.scope,
    });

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

      const clientIp = getClientIp(req);
      if (!isIpAllowed(clientIp, client.allowedIps)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'token',
          status: 'failed',
          redirectUri,
          scope: record.scope,
          reason: 'IP not allowed',
        });
        console.warn(`[OAuth] IP blocked on /oauth/token for "${client.clientId}" from ${clientIp}`);
        sendOAuthError(res, 403, 'ip_not_allowed', 'Client IP is not permitted for this OAuth client.');
        return;
      }

      if (clientId && !timingSafeEqualString(clientId, record.clientId)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'token',
          status: 'failed',
          redirectUri,
          scope: record.scope,
          reason: 'client_id mismatch',
        });
        sendOAuthError(res, 400, 'invalid_grant', 'client_id does not match authorization request.');
        return;
      }

      if (client.clientSecret && !accountStore.verifyOAuthClientSecret(client, clientSecret)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'token',
          status: 'failed',
          redirectUri,
          scope: record.scope,
          reason: 'Invalid client_secret',
        });
        sendOAuthError(res, 401, 'invalid_client', 'Invalid or missing client_secret.');
        return;
      }

      if (record.redirectUri !== redirectUri) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'token',
          status: 'failed',
          redirectUri,
          scope: record.scope,
          reason: 'redirect_uri mismatch',
        });
        sendOAuthError(res, 400, 'invalid_grant', 'redirect_uri does not match authorization request.');
        return;
      }

      const computedChallenge = sha256Base64Url(codeVerifier, 'ascii');

      if (!timingSafeEqualString(computedChallenge, record.codeChallenge)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'token',
          status: 'failed',
          redirectUri,
          scope: record.scope,
          reason: 'PKCE verification failed',
        });
        sendOAuthError(res, 400, 'invalid_grant', 'PKCE code_verifier verification failed.');
        return;
      }

      await recordClientAuthLog(req, client.clientId, {
        event: 'token',
        status: 'ok',
        redirectUri: record.redirectUri,
        scope: record.scope,
      });

      const tokenResponse = issueTokens(config, record.clientId, record.scope, record.resource, {
        accessTokenTtlSeconds: client.accessTokenTtlSeconds,
        tokenVersion: client.tokenVersion,
      });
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

      const tokenStatus = evaluateOAuthTokenForClient(payload, client);
      if (!tokenStatus.valid) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'refresh',
          status: 'failed',
          scope: payload.scope,
          reason: tokenStatus.reason === 'revoked' ? 'Refresh token revoked' : 'Refresh token expired',
        });
        sendOAuthError(
          res,
          400,
          'invalid_grant',
          tokenStatus.reason === 'revoked'
            ? 'Refresh token has been revoked.'
            : 'Refresh token is expired.',
        );
        return;
      }

      const clientIp = getClientIp(req);
      if (!isIpAllowed(clientIp, client.allowedIps)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'refresh',
          status: 'failed',
          scope: payload.scope,
          reason: 'IP not allowed',
        });
        console.warn(`[OAuth] IP blocked on /oauth/token for "${client.clientId}" from ${clientIp}`);
        sendOAuthError(res, 403, 'ip_not_allowed', 'Client IP is not permitted for this OAuth client.');
        return;
      }

      if (clientId && !timingSafeEqualString(clientId, payload.client_id)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'refresh',
          status: 'failed',
          scope: payload.scope,
          reason: 'client_id mismatch',
        });
        sendOAuthError(res, 400, 'invalid_grant', 'client_id does not match refresh token.');
        return;
      }

      if (client.clientSecret && !accountStore.verifyOAuthClientSecret(client, clientSecret)) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'refresh',
          status: 'failed',
          scope: payload.scope,
          reason: 'Invalid client_secret',
        });
        sendOAuthError(res, 401, 'invalid_client', 'Invalid or missing client_secret.');
        return;
      }

      const requestedScope =
        asString(req.body?.scope).trim() || payload.scope || client.scopes.join(' ') || DEFAULT_SCOPE;
      const scopeError = validateRequestedScopes(requestedScope, client.scopes);
      if (scopeError) {
        await recordClientAuthLog(req, client.clientId, {
          event: 'refresh',
          status: 'failed',
          scope: requestedScope,
          reason: scopeError,
        });
        sendOAuthError(res, 400, 'invalid_scope', scopeError);
        return;
      }

      await recordClientAuthLog(req, client.clientId, {
        event: 'refresh',
        status: 'ok',
        scope: requestedScope,
      });

      const tokenResponse = issueTokens(config, payload.client_id, requestedScope, payload.aud, {
        accessTokenTtlSeconds: client.accessTokenTtlSeconds,
        tokenVersion: client.tokenVersion,
      });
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
