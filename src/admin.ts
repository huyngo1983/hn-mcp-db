import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Express, Request, Response, RequestHandler } from 'express';
import {
  AccountConflictError,
  AccountNotFoundError,
  AccountValidationError,
  timingSafeEqualString,
  type AccountStore,
} from './accounts.js';
import type { AppConfig } from './config.js';
import {
  DatabaseValidationError,
  type DatabaseManager,
  type McpProvider,
  type MongoSettingsPatch,
  type MssqlSettingsPatch,
  type PgSettingsPatch,
} from './db/index.js';
import { QUERY_LOG_TTL_SECONDS, type RedisCoordinator } from './redis.js';

const ADMIN_SESSION_COOKIE = 'hn_mcp_admin_session';
const ADMIN_SESSION_TTL_SECONDS = 4 * 3600; // 4 hours
const MAX_FAILED_ATTEMPTS = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

interface AdminSessionPayload {
  type: 'admin_session';
  sub: 'admin';
  iat: number;
  exp: number;
  jti: string;
}

interface FailedLoginRecord {
  count: number;
  resetAt: number;
}

const SESSION_HEADER_B64 = Buffer.from(
  JSON.stringify({ alg: 'HS256', typ: 'JWT' }),
  'utf8',
).toString('base64url');

export function loadAdminPageTemplate(
  filePath = path.resolve(process.cwd(), 'data', 'adminPage.html'),
): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Admin page HTML template not found at "${filePath}".`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) {
    return cookies;
  }

  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }
    const name = part.slice(0, eqIndex).trim();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!name) {
      continue;
    }
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch {
      cookies[name] = rawValue;
    }
  }

  return cookies;
}

function signAdminSession(tokenSecret: string): { token: string; payload: AdminSessionPayload } {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload: AdminSessionPayload = {
    type: 'admin_session',
    sub: 'admin',
    iat: nowSeconds,
    exp: nowSeconds + ADMIN_SESSION_TTL_SECONDS,
    jti: crypto.randomUUID(),
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${SESSION_HEADER_B64}.${payloadB64}`;
  const signature = crypto
    .createHmac('sha256', tokenSecret)
    .update(signingInput, 'utf8')
    .digest('base64url');
  return {
    token: `${signingInput}.${signature}`,
    payload,
  };
}

function verifyAdminSession(token: string, tokenSecret: string): AdminSessionPayload | null {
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
    .createHmac('sha256', tokenSecret)
    .update(signingInput, 'utf8')
    .digest('base64url');

  if (!timingSafeEqualString(signatureB64, expectedSig)) {
    return null;
  }

  try {
    const header = JSON.parse(
      Buffer.from(headerB64, 'base64url').toString('utf8'),
    ) as { alg?: unknown };
    if (header.alg !== 'HS256') {
      return null;
    }

    const payload = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<AdminSessionPayload>;

    if (
      payload.type !== 'admin_session' ||
      payload.sub !== 'admin' ||
      typeof payload.iat !== 'number' ||
      typeof payload.exp !== 'number' ||
      typeof payload.jti !== 'string'
    ) {
      return null;
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (payload.exp <= nowSeconds) {
      return null;
    }

    return payload as AdminSessionPayload;
  } catch {
    return null;
  }
}

function buildSessionCookie(value: string, maxAgeSeconds: number, isHttps: boolean): string {
  const parts = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(value)}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/admin',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (isHttps) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function handleAdminError(res: Response, error: unknown): void {
  if (error instanceof AccountValidationError || error instanceof DatabaseValidationError) {
    res.status(400).json({ error: error.message });
    return;
  }
  if (error instanceof AccountConflictError) {
    res.status(409).json({ error: error.message });
    return;
  }
  if (error instanceof AccountNotFoundError) {
    res.status(404).json({ error: error.message });
    return;
  }
  console.error('[Admin API Error]', error);
  res.status(500).json({ error: 'Internal server error in admin API.' });
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asOptionalNullableString(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  return typeof value === 'string' ? value : undefined;
}

function asOptionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

function asOptionalStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((item): item is string => typeof item === 'string');
}

function parseMssqlPatch(body: Record<string, unknown>): MssqlSettingsPatch {
  const modeRaw = asOptionalString(body.mode);
  const mode = modeRaw === 'connectionString' || modeRaw === 'params' ? modeRaw : undefined;
  return {
    enabled: asOptionalBoolean(body.enabled),
    mode,
    connectionString: asOptionalString(body.connectionString),
    clearConnectionString: asOptionalBoolean(body.clearConnectionString),
    host: asOptionalString(body.host),
    port: asOptionalNumber(body.port),
    user: asOptionalString(body.user),
    password: asOptionalString(body.password),
    clearPassword: asOptionalBoolean(body.clearPassword),
    database: asOptionalString(body.database),
    encrypt: asOptionalBoolean(body.encrypt),
    trustServerCertificate: asOptionalBoolean(body.trustServerCertificate),
    allowedTables: asOptionalStringArray(body.allowedTables),
  };
}

function parseMongoPatch(body: Record<string, unknown>): MongoSettingsPatch {
  const modeRaw = asOptionalString(body.mode);
  const mode = modeRaw === 'uri' || modeRaw === 'params' ? modeRaw : undefined;
  return {
    enabled: asOptionalBoolean(body.enabled),
    mode,
    uri: asOptionalString(body.uri),
    clearUri: asOptionalBoolean(body.clearUri),
    host: asOptionalString(body.host),
    port: asOptionalNumber(body.port),
    user: asOptionalString(body.user),
    password: asOptionalString(body.password),
    clearPassword: asOptionalBoolean(body.clearPassword),
    database: asOptionalString(body.database),
    authSource: asOptionalString(body.authSource),
    allowedCollections: asOptionalStringArray(body.allowedCollections),
  };
}

function parsePgPatch(body: Record<string, unknown>): PgSettingsPatch {
  const modeRaw = asOptionalString(body.mode);
  const mode = modeRaw === 'connectionString' || modeRaw === 'params' ? modeRaw : undefined;
  return {
    enabled: asOptionalBoolean(body.enabled),
    mode,
    connectionString: asOptionalString(body.connectionString),
    clearConnectionString: asOptionalBoolean(body.clearConnectionString),
    host: asOptionalString(body.host),
    port: asOptionalNumber(body.port),
    user: asOptionalString(body.user),
    password: asOptionalString(body.password),
    clearPassword: asOptionalBoolean(body.clearPassword),
    database: asOptionalString(body.database),
    ssl: asOptionalBoolean(body.ssl),
    rejectUnauthorized: asOptionalBoolean(body.rejectUnauthorized),
    allowedTables: asOptionalStringArray(body.allowedTables),
  };
}

export function registerAdminRoutes(
  app: Express,
  config: AppConfig,
  accountStore: AccountStore,
  databaseManager: DatabaseManager,
  adminPageTemplate?: string,
  redis?: RedisCoordinator,
): void {
  if (!config.admin.enabled || !config.admin.password) {
    return;
  }

  const adminPassword = config.admin.password;
  const tokenSecret = config.oauth.tokenSecret;
  const isHttps = config.publicUrl.startsWith('https://');
  const template = adminPageTemplate ?? loadAdminPageTemplate();

  const failedLogins = new Map<string, FailedLoginRecord>();

  const pruneRateLimits = (nowMs: number): void => {
    for (const [ip, record] of failedLogins.entries()) {
      if (record.resetAt <= nowMs) {
        failedLogins.delete(ip);
      }
    }
  };

  const requireAdminSession: RequestHandler = async (req, res, next) => {
    setNoStoreHeaders(res);
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[ADMIN_SESSION_COOKIE];
    const payload = token ? verifyAdminSession(token, tokenSecret) : null;
    if (!payload) {
      res.status(401).json({ error: 'Unauthorized. Please sign in.' });
      return;
    }

    if (redis) {
      try {
        const exists = await redis.hasAdminSession(payload.jti);
        if (!exists) {
          res.status(401).json({ error: 'Session expired or logged out. Please sign in.' });
          return;
        }
      } catch (err) {
        console.error('[Admin] Failed to verify session in Redis:', err);
        res.status(500).json({ error: 'Failed to verify admin session.' });
        return;
      }
    }

    next();
  };

  // 1. Admin Management UI HTML page
  app.get('/admin', (_req: Request, res: Response) => {
    setNoStoreHeaders(res);
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    );
    res.status(200).type('html').send(template);
  });

  // 2. Admin login (rate-limited per IP; stores session in Redis when enabled)
  app.post('/admin/login', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const nowMs = Date.now();
    pruneRateLimits(nowMs);

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const record = failedLogins.get(clientIp);
    if (record && record.count >= MAX_FAILED_ATTEMPTS && record.resetAt > nowMs) {
      const retryAfterSeconds = Math.max(1, Math.ceil((record.resetAt - nowMs) / 1000));
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.status(429).json({
        error: `Too many failed login attempts. Try again in ${retryAfterSeconds} seconds.`,
      });
      return;
    }

    const submittedPassword = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!submittedPassword || !timingSafeEqualString(submittedPassword, adminPassword)) {
      const nextCount = record && record.resetAt > nowMs ? record.count + 1 : 1;
      const nextResetAt = record && record.resetAt > nowMs ? record.resetAt : nowMs + RATE_LIMIT_WINDOW_MS;
      failedLogins.set(clientIp, { count: nextCount, resetAt: nextResetAt });
      res.status(401).json({ error: 'Invalid admin password.' });
      return;
    }

    failedLogins.delete(clientIp);
    const { token: sessionToken, payload } = signAdminSession(tokenSecret);
    if (redis) {
      try {
        await redis.saveAdminSession(
          payload.jti,
          {
            jti: payload.jti,
            sub: payload.sub,
            ip: clientIp,
            userAgent: req.get('user-agent') || 'unknown',
            createdAt: new Date(payload.iat * 1000).toISOString(),
            expiresAt: new Date(payload.exp * 1000).toISOString(),
          },
          ADMIN_SESSION_TTL_SECONDS,
        );
      } catch (err) {
        console.error('[Admin] Failed to store session in Redis:', err);
        res.status(500).json({ error: 'Failed to persist admin session.' });
        return;
      }
    }

    res.setHeader('Set-Cookie', buildSessionCookie(sessionToken, ADMIN_SESSION_TTL_SECONDS, isHttps));
    res.status(200).json({ ok: true });
  });

  // 3. Admin logout (removes session from Redis when enabled)
  app.post('/admin/logout', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    if (redis) {
      const cookies = parseCookies(req.headers.cookie);
      const token = cookies[ADMIN_SESSION_COOKIE];
      const payload = token ? verifyAdminSession(token, tokenSecret) : null;
      if (payload) {
        await redis.deleteAdminSession(payload.jti).catch((err: unknown) => {
          console.error('[Admin] Failed to delete session from Redis:', err);
        });
      }
    }
    res.setHeader('Set-Cookie', buildSessionCookie('', 0, isHttps));
    res.status(200).json({ ok: true });
  });

  // 4. List masked accounts + summary & reload from disk
  app.get('/admin/api/accounts', requireAdminSession, (_req: Request, res: Response) => {
    res.status(200).json({
      ...accountStore.listMaskedAccounts(),
      summary: accountStore.getSummary(),
    });
  });

  app.post('/admin/api/reload', requireAdminSession, async (_req: Request, res: Response) => {
    try {
      const summary = accountStore.reloadFromDisk();
      databaseManager.reloadFromDisk();

      if (redis) {
        await redis.publishReload({ scope: 'accounts' });
        const providers: McpProvider[] = ['mssql', 'mongo', 'pg'];
        await Promise.all(providers.map((p) => redis.invalidateProviderCache(p)));
        await redis.publishReload({ scope: 'databases' });
      }

      res.status(200).json({ ok: true, summary });
    } catch (error) {
      if (
        error instanceof AccountValidationError ||
        error instanceof AccountConflictError ||
        error instanceof AccountNotFoundError ||
        error instanceof DatabaseValidationError
      ) {
        handleAdminError(res, error);
        return;
      }
      const msg = error instanceof Error ? error.message : 'Failed to reload configuration files.';
      res.status(400).json({ error: msg });
    }
  });

  // 5. API Keys CRUD
  app.post('/admin/api/api-keys', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const id = asOptionalString(body.id);
      const name = asOptionalString(body.name);
      if (id === undefined || name === undefined) {
        throw new AccountValidationError('Parameters "id" and "name" are required.');
      }

      const account = await accountStore.createApiKey({
        id,
        name,
        key: asOptionalString(body.key),
        enabled: asOptionalBoolean(body.enabled),
        expiresAt: asOptionalNullableString(body.expiresAt),
      });
      res.status(201).json({ account });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.patch('/admin/api/api-keys/:id', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await accountStore.updateApiKey(String(req.params.id), {
        name: asOptionalString(body.name),
        key: asOptionalString(body.key),
        rotateKey: asOptionalBoolean(body.rotateKey),
        enabled: asOptionalBoolean(body.enabled),
        expiresAt: asOptionalNullableString(body.expiresAt),
      });
      res.status(200).json(result);
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.delete('/admin/api/api-keys/:id', requireAdminSession, async (req: Request, res: Response) => {
    try {
      await accountStore.deleteApiKey(String(req.params.id));
      res.status(204).end();
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  // 6. OAuth Clients CRUD
  app.post('/admin/api/oauth-clients', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const clientId = asOptionalString(body.clientId);
      const name = asOptionalString(body.name);
      const approvalPassword = asOptionalString(body.approvalPassword);
      if (clientId === undefined || name === undefined || approvalPassword === undefined) {
        throw new AccountValidationError(
          'Parameters "clientId", "name", and "approvalPassword" are required.',
        );
      }

      const client = await accountStore.createOAuthClient({
        clientId,
        name,
        approvalPassword,
        clientSecret: asOptionalNullableString(body.clientSecret),
        generateSecret: asOptionalBoolean(body.generateSecret),
        enabled: asOptionalBoolean(body.enabled),
        redirectUris: asOptionalStringArray(body.redirectUris),
        scopes: asOptionalStringArray(body.scopes),
      });
      const { approvalPassword: _hashedApprovalPassword, ...safeClient } = client;
      res.status(201).json({ client: safeClient });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.patch(
    '/admin/api/oauth-clients/:clientId',
    requireAdminSession,
    async (req: Request, res: Response) => {
      try {
        const body = (req.body ?? {}) as Record<string, unknown>;
        const result = await accountStore.updateOAuthClient(String(req.params.clientId), {
          name: asOptionalString(body.name),
          approvalPassword: asOptionalString(body.approvalPassword),
          clientSecret: asOptionalNullableString(body.clientSecret),
          generateSecret: asOptionalBoolean(body.generateSecret),
          enabled: asOptionalBoolean(body.enabled),
          redirectUris: asOptionalStringArray(body.redirectUris),
          scopes: asOptionalStringArray(body.scopes),
        });
        res.status(200).json(result);
      } catch (error) {
        handleAdminError(res, error);
      }
    },
  );

  app.delete(
    '/admin/api/oauth-clients/:clientId',
    requireAdminSession,
    async (req: Request, res: Response) => {
      try {
        await accountStore.deleteOAuthClient(String(req.params.clientId));
        res.status(204).end();
      } catch (error) {
        handleAdminError(res, error);
      }
    },
  );

  // 7. Database Configurations (MSSQL, MongoDB & PostgreSQL) with hot-reload and connection test
  app.get('/admin/api/databases', requireAdminSession, async (_req: Request, res: Response) => {
    const masked = databaseManager.getMaskedConfig();
    if (redis) {
      const providers: McpProvider[] = ['mssql', 'mongo', 'pg'];
      await Promise.all(
        providers.map(async (provider) => {
          if (databaseManager.isProviderAllowedByEnv(provider)) {
            return;
          }
          const remote = await redis.getDbStatus(provider);
          if (remote) {
            masked[provider].status = {
              connected: remote.connected,
              target: remote.target,
            };
          }
        }),
      );
    }
    res.status(200).json(masked);
  });

  app.put('/admin/api/databases/mssql', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mssql = await databaseManager.updateMssql(parseMssqlPatch(body));
      res.status(200).json({ mssql });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.put('/admin/api/databases/mongo', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const mongo = await databaseManager.updateMongo(parseMongoPatch(body));
      res.status(200).json({ mongo });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.put('/admin/api/databases/pg', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const pg = await databaseManager.updatePg(parsePgPatch(body));
      res.status(200).json({ pg });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.post(
    '/admin/api/databases/mssql/test',
    requireAdminSession,
    async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await databaseManager.testMssql(parseMssqlPatch(body));
      res.status(200).json(result);
    },
  );

  app.post(
    '/admin/api/databases/mongo/test',
    requireAdminSession,
    async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await databaseManager.testMongo(parseMongoPatch(body));
      res.status(200).json(result);
    },
  );

  app.post(
    '/admin/api/databases/pg/test',
    requireAdminSession,
    async (req: Request, res: Response) => {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await databaseManager.testPg(parsePgPatch(body));
      res.status(200).json(result);
    },
  );

  // 8. Query Logs (1-hour sliding window stored in Redis)
  app.get('/admin/api/logs', requireAdminSession, async (req: Request, res: Response) => {
    if (!redis) {
      res.status(200).json({
        redisEnabled: false,
        ttlSeconds: QUERY_LOG_TTL_SECONDS,
        count: 0,
        logs: [],
      });
      return;
    }

    const rawProvider = asOptionalString(req.query.provider)?.trim().toLowerCase();
    const provider: McpProvider | undefined =
      rawProvider === 'mssql' || rawProvider === 'mongo' || rawProvider === 'pg'
        ? rawProvider
        : undefined;

    const rawStatus = asOptionalString(req.query.status)?.trim().toLowerCase();
    const status: 'ok' | 'error' | undefined =
      rawStatus === 'ok' || rawStatus === 'error' ? rawStatus : undefined;

    const accountId = asOptionalString(req.query.accountId)?.trim() || undefined;
    const rawLimit = asOptionalNumber(req.query.limit);
    const limit = rawLimit !== undefined ? Math.max(1, Math.min(rawLimit, 500)) : 100;

    const logs = await redis.getQueryLogs({
      provider,
      status,
      accountId,
      limit,
    });

    res.status(200).json({
      redisEnabled: true,
      ttlSeconds: QUERY_LOG_TTL_SECONDS,
      count: logs.length,
      logs,
    });
  });

  app.delete('/admin/api/logs', requireAdminSession, async (_req: Request, res: Response) => {
    if (redis) {
      await redis.clearQueryLogs();
    }
    res.status(204).end();
  });
}
