import path from 'node:path';
import express, { type Express, type Request, type Response, type RequestHandler } from 'express';
import {
  DatabaseConflictError,
  DatabaseNotFoundError,
  DatabaseValidationError,
  type CreateConnectionInput,
  type DatabaseManager,
  type McpProvider,
  type MongoSettingsPatch,
  type MssqlSettingsPatch,
  type PgSettingsPatch,
  type UpdateConnectionPatch,
} from './db/index.js';
import {
  AccountConflictError,
  AccountNotFoundError,
  AccountValidationError,
  type AccountStore,
} from './lib/accounts.js';
import {
  formatAuditLogsAsCsv,
  getLogFileNameForDate,
  isValidLogDate,
  type AuditLogStore,
  type QueryLogEntry,
} from './lib/auditLogs.js';
import type { AppConfig } from './lib/config.js';
import {
  generateUuid,
  signHs256Jwt,
  timingSafeEqualString,
  verifyHs256Jwt,
} from './lib/crypto.js';
import type { RedisCoordinator } from './lib/redis.js';
import type { UsageStatsStore } from './lib/usageStats.js';
import {
  asOptionalBoolean,
  asOptionalNullableString,
  asOptionalNumber,
  asOptionalString,
  asOptionalStringArray,
  getClientIp,
  loadTextFileOrThrow,
  setNoStoreHeaders,
} from './lib/utils.js';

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

export function getDefaultAdminUiDir(): string {
  return path.resolve(process.cwd(), 'public', 'admin');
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
    jti: generateUuid(),
  };

  return {
    token: signHs256Jwt(payload, tokenSecret),
    payload,
  };
}

function verifyAdminSession(token: string, tokenSecret: string): AdminSessionPayload | null {
  const payload = verifyHs256Jwt<Partial<AdminSessionPayload>>(token, tokenSecret);
  if (!payload) {
    return null;
  }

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
  if (error instanceof AccountConflictError || error instanceof DatabaseConflictError) {
    res.status(409).json({ error: error.message });
    return;
  }
  if (error instanceof AccountNotFoundError || error instanceof DatabaseNotFoundError) {
    res.status(404).json({ error: error.message });
    return;
  }
  console.error('[Admin API Error]', error);
  res.status(500).json({ error: 'Internal server error in admin API.' });
}

function parseProvider(raw: unknown): McpProvider | undefined {
  const val = asOptionalString(raw)?.trim().toLowerCase();
  if (val === 'mssql' || val === 'mongo' || val === 'pg') {
    return val;
  }
  return undefined;
}

function parseMssqlPatch(body: Record<string, unknown>): MssqlSettingsPatch {
  const modeRaw = asOptionalString(body.mode);
  const mode = modeRaw === 'connectionString' || modeRaw === 'params' ? modeRaw : undefined;
  return {
    name: asOptionalString(body.name),
    description: asOptionalString(body.description),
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
    name: asOptionalString(body.name),
    description: asOptionalString(body.description),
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
    name: asOptionalString(body.name),
    description: asOptionalString(body.description),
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

function stripUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function parseCreateConnectionBody(body: Record<string, unknown>): CreateConnectionInput {
  const id = asOptionalString(body.id)?.trim();
  const name = asOptionalString(body.name)?.trim();
  const provider = parseProvider(body.provider);
  if (!id || !name || !provider) {
    throw new DatabaseValidationError(
      'Parameters "id", "name", and valid "provider" (mssql | mongo | pg) are required.',
    );
  }

  if (provider === 'mssql') {
    return {
      id,
      name,
      provider,
      ...(stripUndefined(parseMssqlPatch(body) as Record<string, unknown>) as MssqlSettingsPatch),
    };
  }
  if (provider === 'mongo') {
    return {
      id,
      name,
      provider,
      ...(stripUndefined(parseMongoPatch(body) as Record<string, unknown>) as MongoSettingsPatch),
    };
  }
  return {
    id,
    name,
    provider,
    ...(stripUndefined(parsePgPatch(body) as Record<string, unknown>) as PgSettingsPatch),
  };
}

function parseUpdateConnectionBody(
  body: Record<string, unknown>,
  providerHint?: McpProvider,
): UpdateConnectionPatch {
  const provider = parseProvider(body.provider) ?? providerHint;
  if (provider === 'mssql') {
    return {
      ...(body.provider !== undefined ? { provider: 'mssql' as const } : {}),
      ...(stripUndefined(parseMssqlPatch(body) as Record<string, unknown>) as MssqlSettingsPatch),
    };
  }
  if (provider === 'mongo') {
    return {
      ...(body.provider !== undefined ? { provider: 'mongo' as const } : {}),
      ...(stripUndefined(parseMongoPatch(body) as Record<string, unknown>) as MongoSettingsPatch),
    };
  }
  if (provider === 'pg') {
    return {
      ...(body.provider !== undefined ? { provider: 'pg' as const } : {}),
      ...(stripUndefined(parsePgPatch(body) as Record<string, unknown>) as PgSettingsPatch),
    };
  }

  throw new DatabaseValidationError('Invalid or unknown database provider.');
}

function parseTestConnectionBody(
  body: Record<string, unknown>,
  providerHint?: McpProvider,
): Record<string, unknown> {
  const provider = parseProvider(body.provider) ?? providerHint;
  if (!provider) {
    throw new DatabaseValidationError(
      'Parameter "provider" (mssql | mongo | pg) is required to test a connection.',
    );
  }
  const baseFields = {
    ...(asOptionalString(body.id) ? { id: asOptionalString(body.id) } : {}),
    provider,
  };
  if (provider === 'mssql') {
    return { ...baseFields, ...stripUndefined(parseMssqlPatch(body) as Record<string, unknown>) };
  }
  if (provider === 'mongo') {
    return { ...baseFields, ...stripUndefined(parseMongoPatch(body) as Record<string, unknown>) };
  }
  return { ...baseFields, ...stripUndefined(parsePgPatch(body) as Record<string, unknown>) };
}

export function registerAdminRoutes(
  app: Express,
  config: AppConfig,
  accountStore: AccountStore,
  databaseManager: DatabaseManager,
  adminUiDir?: string,
  redis?: RedisCoordinator,
  auditLogStore?: AuditLogStore,
  usageStatsStore?: UsageStatsStore,
): void {
  if (!config.admin.enabled || !config.admin.password) {
    return;
  }

  const adminPassword = config.admin.password;
  const tokenSecret = config.oauth.tokenSecret;
  const isHttps = config.publicUrl.startsWith('https://');
  const uiDir = adminUiDir ?? getDefaultAdminUiDir();
  const indexHtmlPath = path.join(uiDir, 'index.html');
  const adminIndexHtml = loadTextFileOrThrow(
    indexHtmlPath,
    `Admin UI index.html not found at "${indexHtmlPath}".`,
  );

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

  // 1. Admin Management UI static assets & HTML shell (strict CSP: zero inline scripts/styles)
  app.use(
    '/admin/assets',
    express.static(uiDir, {
      index: false,
      setHeaders: (res) => {
        res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  app.get('/admin', (_req: Request, res: Response) => {
    setNoStoreHeaders(res);
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; style-src 'self'; script-src 'self'",
    );
    res.status(200).type('html').send(adminIndexHtml);
  });

  // 2. Admin login (rate-limited per IP; stores session in Redis when enabled)
  app.post('/admin/login', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const nowMs = Date.now();
    pruneRateLimits(nowMs);

    const clientIp = getClientIp(req);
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
        await redis.invalidateAllDatabaseCaches();
        await redis.publishReload({ scope: 'databases' });
      }

      res.status(200).json({ ok: true, summary });
    } catch (error) {
      if (
        error instanceof AccountValidationError ||
        error instanceof AccountConflictError ||
        error instanceof AccountNotFoundError ||
        error instanceof DatabaseValidationError ||
        error instanceof DatabaseConflictError ||
        error instanceof DatabaseNotFoundError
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
        allowedDatabases: asOptionalStringArray(body.allowedDatabases),
        allowedIps: asOptionalStringArray(body.allowedIps),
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
        allowedDatabases: asOptionalStringArray(body.allowedDatabases),
        allowedIps: asOptionalStringArray(body.allowedIps),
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
        accessTokenTtlSeconds: asOptionalNumber(body.accessTokenTtlSeconds),
        refreshTokenTtlSeconds: asOptionalNumber(body.refreshTokenTtlSeconds),
        allowedDatabases: asOptionalStringArray(body.allowedDatabases),
        allowedIps: asOptionalStringArray(body.allowedIps),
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
          accessTokenTtlSeconds: asOptionalNumber(body.accessTokenTtlSeconds),
          refreshTokenTtlSeconds: asOptionalNumber(body.refreshTokenTtlSeconds),
          allowedDatabases: asOptionalStringArray(body.allowedDatabases),
          allowedIps: asOptionalStringArray(body.allowedIps),
        });
        res.status(200).json(result);
      } catch (error) {
        handleAdminError(res, error);
      }
    },
  );

  app.post(
    '/admin/api/oauth-clients/:clientId/revoke-tokens',
    requireAdminSession,
    async (req: Request, res: Response) => {
      try {
        const result = await accountStore.revokeOAuthClientTokens(String(req.params.clientId));
        res.status(200).json(result);
      } catch (error) {
        handleAdminError(res, error);
      }
    },
  );

  app.delete(
    '/admin/api/oauth-clients/:clientId/logs',
    requireAdminSession,
    async (req: Request, res: Response) => {
      try {
        await accountStore.clearOAuthClientLogs(String(req.params.clientId));
        res.status(204).end();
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

  // 7. Database Connections CRUD (v2 multi-database) with hot-reload & connection test
  app.get('/admin/api/databases', requireAdminSession, async (_req: Request, res: Response) => {
    const masked = databaseManager.getMaskedConfig();
    if (redis) {
      await Promise.all(
        masked.connections.map(async (conn) => {
          if (conn.envAllowed) {
            return;
          }
          const remote = await redis.getDbStatus(conn.id);
          if (remote) {
            conn.status = {
              connected: remote.connected,
              target: remote.target,
            };
          }
        }),
      );
    }
    res.status(200).json(masked);
  });

  app.post('/admin/api/databases', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const input = parseCreateConnectionBody(body);
      const connection = await databaseManager.createConnection(input);
      res.status(201).json({ connection });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.put('/admin/api/databases/:id', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const existing = databaseManager
        .getMaskedConfig()
        .connections.find((c) => c.id === id);
      const body = (req.body ?? {}) as Record<string, unknown>;
      const patch = parseUpdateConnectionBody(body, existing?.provider);
      const connection = await databaseManager.updateConnection(id, patch);
      res.status(200).json({ connection });
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.delete('/admin/api/databases/:id', requireAdminSession, async (req: Request, res: Response) => {
    try {
      await databaseManager.deleteConnection(String(req.params.id));
      res.status(204).end();
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.post('/admin/api/databases/test', requireAdminSession, async (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const payload = parseTestConnectionBody(body);
      const result = await databaseManager.testConnection(payload);
      res.status(200).json(result);
    } catch (error) {
      handleAdminError(res, error);
    }
  });

  app.post(
    '/admin/api/databases/:id/test',
    requireAdminSession,
    async (req: Request, res: Response) => {
      try {
        const id = String(req.params.id);
        const existing = databaseManager
          .getMaskedConfig()
          .connections.find((c) => c.id === id);
        if (!existing) {
          throw new DatabaseNotFoundError(`Database connection "${id}" was not found.`);
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const payload = parseTestConnectionBody(body, existing.provider);
        const result = await databaseManager.testConnection(payload, id);
        res.status(200).json(result);
      } catch (error) {
        handleAdminError(res, error);
      }
    },
  );

  // 8. Query & Audit Logs (daily JSON files: data/logs/logs-YYYY-MM-DD.json + CSV/JSON export)
  const parseLogDateParam = (
    raw: unknown,
  ): { ok: true; date: string | undefined } | { ok: false; error: string } => {
    const trimmed = asOptionalString(raw)?.trim();
    if (!trimmed || trimmed.toLowerCase() === 'all') {
      return { ok: true, date: undefined };
    }
    if (!isValidLogDate(trimmed)) {
      return { ok: false, error: 'Invalid date parameter. Expected YYYY-MM-DD.' };
    }
    return { ok: true, date: trimmed };
  };

  const parseLogQueryParams = (req: Request, maxLimit: number, defaultLimit: number) => {
    const dateResult = parseLogDateParam(req.query.date);
    if (!dateResult.ok) {
      return { ok: false as const, error: dateResult.error };
    }

    const rawProvider = asOptionalString(req.query.provider)?.trim().toLowerCase();
    const provider: McpProvider | undefined =
      rawProvider === 'mssql' || rawProvider === 'mongo' || rawProvider === 'pg'
        ? rawProvider
        : undefined;

    const databaseId = asOptionalString(req.query.databaseId)?.trim() || undefined;

    const rawStatus = asOptionalString(req.query.status)?.trim().toLowerCase();
    const status: 'ok' | 'error' | undefined =
      rawStatus === 'ok' || rawStatus === 'error' ? rawStatus : undefined;

    const accountId = asOptionalString(req.query.accountId)?.trim() || undefined;
    const rawLimit = asOptionalNumber(req.query.limit);
    const limit = rawLimit !== undefined ? Math.max(1, Math.min(rawLimit, maxLimit)) : defaultLimit;

    return { ok: true as const, date: dateResult.date, provider, databaseId, status, accountId, limit };
  };

  const fetchFilteredLogs = (
    params: Extract<ReturnType<typeof parseLogQueryParams>, { ok: true }>,
  ): QueryLogEntry[] => {
    if (!auditLogStore) {
      return [];
    }
    return auditLogStore.query({
      date: params.date,
      provider: params.provider,
      databaseId: params.databaseId,
      status: params.status,
      accountId: params.accountId,
      limit: params.limit,
    });
  };

  app.get('/admin/api/logs', requireAdminSession, (req: Request, res: Response) => {
    const params = parseLogQueryParams(req, 500, 100);
    if (!params.ok) {
      res.status(400).json({ error: params.error });
      return;
    }

    const availableDates = auditLogStore ? auditLogStore.listDates() : [];
    const logs = fetchFilteredLogs(params);

    res.status(200).json({
      availableDates,
      selectedDate: params.date ?? null,
      fileName: params.date ? getLogFileNameForDate(params.date) : null,
      count: logs.length,
      logs,
    });
  });

  app.get('/admin/api/logs/export', requireAdminSession, (req: Request, res: Response) => {
    const params = parseLogQueryParams(req, 5000, 5000);
    if (!params.ok) {
      res.status(400).json({ error: params.error });
      return;
    }

    const rawFormat = asOptionalString(req.query.format)?.trim().toLowerCase();
    const format: 'csv' | 'json' = rawFormat === 'csv' ? 'csv' : 'json';

    const logs = fetchFilteredLogs(params);
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const filename = params.date
      ? `hn-mcp-db-logs-${params.date}.${format}`
      : `hn-mcp-db-logs-all-${stamp}.${format}`;

    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    if (format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.status(200).send(formatAuditLogsAsCsv(logs));
      return;
    }

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).send(
      `${JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          date: params.date ?? 'all',
          count: logs.length,
          logs,
        },
        null,
        2,
      )}\n`,
    );
  });

  app.delete('/admin/api/logs', requireAdminSession, (req: Request, res: Response) => {
    const dateResult = parseLogDateParam(req.query.date);
    if (!dateResult.ok) {
      res.status(400).json({ error: dateResult.error });
      return;
    }

    if (auditLogStore) {
      auditLogStore.clear(dateResult.date);
    }
    res.status(204).end();
  });

  // 9. MCP Tool Usage Statistics (persisted to data/usage-stats.json)
  app.get('/admin/api/stats', requireAdminSession, (_req: Request, res: Response) => {
    if (!usageStatsStore) {
      res.status(200).json({ enabled: false, stats: null });
      return;
    }
    res.status(200).json({
      enabled: true,
      stats: usageStatsStore.getStats(),
    });
  });

  app.delete('/admin/api/stats', requireAdminSession, (_req: Request, res: Response) => {
    if (usageStatsStore) {
      usageStatsStore.reset();
    }
    res.status(204).end();
  });
}
