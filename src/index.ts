import type http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import { registerAdminRoutes } from './admin.js';
import { loadDatabaseManager } from './db/index.js';
import { setQueryLogSink } from './db/logger.js';
import { loadAccountStore } from './lib/accounts.js';
import { createAuditLogStore } from './lib/auditLogs.js';
import { loadConfig } from './lib/config.js';
import { createRedisCoordinator } from './lib/redis.js';
import { createUsageStatsStore } from './lib/usageStats.js';
import { escapeHtml, loadTextFileOrThrow, replaceTemplateToken } from './lib/utils.js';
import { registerMcpRoutes } from './mcp/index.js';
import { registerOAuthRoutes } from './oauth.js';

const config = loadConfig();
const accountStore = loadAccountStore();
const databaseManager = loadDatabaseManager(
  undefined,
  config.allowedProviders,
  config.allowedDatabases,
);
const redis = config.redis ? createRedisCoordinator(config.redis) : undefined;
const auditLogStore = createAuditLogStore();
const usageStatsStore = createUsageStatsStore();

const landingPageTemplate = loadTextFileOrThrow(
  path.resolve(process.cwd(), 'data', 'landingPage.html'),
  `Landing page HTML template not found at "${path.resolve(process.cwd(), 'data', 'landingPage.html')}".`,
);
const notFoundPageTemplate = loadTextFileOrThrow(
  path.resolve(process.cwd(), 'data', 'notFoundPage.html'),
  `Not-found page HTML template not found at "${path.resolve(process.cwd(), 'data', 'notFoundPage.html')}".`,
);

async function publishLocalDbStatuses(): Promise<void> {
  if (!redis) {
    return;
  }
  const masked = databaseManager.getMaskedConfig();
  await Promise.all(
    masked.connections
      .filter((conn) => conn.envAllowed)
      .map(async (conn) => {
        await redis.publishDbStatus(conn.id, {
          provider: conn.provider,
          enabled: conn.enabled,
          connected: conn.status.connected,
          target: conn.status.target,
        });
      }),
  );
}

setQueryLogSink((entry) => {
  auditLogStore.append(entry);
  usageStatsStore.recordQueryLog(entry);
});

if (redis) {
  accountStore.setOnChange(() => redis.publishReload({ scope: 'accounts' }));

  databaseManager.setOnChange(async (event) => {
    await redis.invalidateDatabaseCache(event.databaseId);
    if (event.action === 'deleted') {
      await redis.clearDbStatus(event.databaseId);
    }
    await redis.publishReload({
      scope: 'databases',
      databaseId: event.databaseId,
      provider: event.provider,
    });
    await publishLocalDbStatuses();
  });

  void redis
    .onReload(async (event) => {
      if (event.scope === 'accounts') {
        const summary = accountStore.reloadFromDisk();
        console.log(
          `[Auth] Reloaded accounts from disk via Redis broadcast (apiKeys: ${summary.apiKeys.enabled}/${summary.apiKeys.total}, oauthClients: ${summary.oauthClients.enabled}/${summary.oauthClients.total})`,
        );
        return;
      }

      if (event.scope === 'databases') {
        databaseManager.reloadFromDisk(event.databaseId);
        console.log(
          `[DB] Reloaded databases from disk via Redis broadcast (databaseId: ${event.databaseId ?? 'all'})`,
        );
        await publishLocalDbStatuses();
      }
    })
    .catch((err: unknown) => {
      console.error('[Redis] Failed to subscribe to reload channel:', err);
    });
}

const app = express();
app.set('trust proxy', true);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// CORS middleware allowing Gemini Web App and any configured extra origins
app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && config.corsAllowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version',
    );
    res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  }

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  next();
});

// Register OAuth 2.1 + PKCE and stateless Streamable HTTP MCP endpoints (/mcp)
if (config.mcpEnabled) {
  registerOAuthRoutes(app, config.oauth, accountStore, undefined, redis);
  registerMcpRoutes(
    app,
    config,
    (allowedDatabases) => databaseManager.getScopedClients(allowedDatabases),
    accountStore,
    redis,
    usageStatsStore,
  );
}

// Register Admin Management UI & APIs (/admin) when enabled
registerAdminRoutes(
  app,
  config,
  accountStore,
  databaseManager,
  undefined,
  redis,
  auditLogStore,
  usageStatsStore,
);

// Health endpoint for VPS / Docker / Nginx checks
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    mcpEnabled: config.mcpEnabled,
    adminEnabled: config.admin.enabled,
    redis: {
      enabled: Boolean(redis),
      connected: redis?.connected ?? false,
    },
    ...databaseManager.getHealthStatus(),
  });
});

// Landing page (GET /)
app.get('/', (_req: Request, res: Response) => {
  const providers = databaseManager.getEnabledProviders();
  const providerBadges =
    providers.length > 0
      ? providers
          .map((p) => `<span class="badge badge-info">${escapeHtml(p)}</span>`)
          .join('')
      : '<span class="badge badge-off">none</span>';

  const mcpEndpoint = config.mcpEnabled
    ? `${config.publicUrl}/mcp`
    : 'Disabled (MCP_ENABLED=false)';

  const adminLinkBlock = config.admin.enabled
    ? '<a class="btn btn-primary" href="/admin">Open Admin UI</a>'
    : '';

  const oauthLinkBlock = config.mcpEnabled
    ? '<a class="btn btn-secondary" href="/.well-known/oauth-authorization-server">OAuth Metadata</a>'
    : '';

  let html = landingPageTemplate;
  html = replaceTemplateToken(html, '{{PUBLIC_URL}}', escapeHtml(config.publicUrl));
  html = replaceTemplateToken(html, '{{MCP_ENDPOINT}}', escapeHtml(mcpEndpoint));
  html = replaceTemplateToken(html, '{{PROVIDERS_BADGES}}', providerBadges);
  html = replaceTemplateToken(html, '{{ADMIN_LINK_BLOCK}}', adminLinkBlock);
  html = replaceTemplateToken(html, '{{OAUTH_LINK_BLOCK}}', oauthLinkBlock);

  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.status(200).type('html').send(html);
});

// 404 Not Found catch-all (HTML for browsers, JSON for API/MCP clients)
app.use((req: Request, res: Response) => {
  const isApiPath =
    req.path.startsWith('/admin/api/') ||
    req.path === '/mcp' ||
    req.path.startsWith('/oauth/') ||
    req.path.startsWith('/.well-known/');

  if (isApiPath || req.accepts(['html', 'json']) === 'json') {
    res.status(404).json({
      error: 'not_found',
      message: `Route ${req.method} ${req.path} not found.`,
    });
    return;
  }

  let html = notFoundPageTemplate;
  html = replaceTemplateToken(html, '{{REQUEST_METHOD}}', escapeHtml(req.method));
  html = replaceTemplateToken(html, '{{REQUEST_PATH}}', escapeHtml(req.path));

  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
  res.status(404).type('html').send(html);
});

let heartbeatTimer: NodeJS.Timeout | undefined;

// Start HTTP server and warm up enabled database connection pools
const httpServer: http.Server = app.listen(config.port, config.host, () => {
  const accountSummary = accountStore.getSummary();
  const enabledProviders = databaseManager.getEnabledProviders();
  const allowedLabel = config.allowedProviders
    ? config.allowedProviders.size > 0
      ? Array.from(config.allowedProviders).join(', ')
      : '(none)'
    : '(all from databases.json)';
  const allowedDatabasesLabel = config.allowedDatabases
    ? config.allowedDatabases.size > 0
      ? Array.from(config.allowedDatabases).join(', ')
      : '(none)'
    : '(all from databases.json)';

  console.log(`[MCP] Database MCP Server listening on http://${config.host}:${config.port}`);
  console.log(`[MCP] Allowed Providers: ${allowedLabel}`);
  console.log(`[MCP] Allowed Databases: ${allowedDatabasesLabel}`);
  console.log(
    `[MCP] Providers:  ${enabledProviders.length > 0 ? enabledProviders.join(', ') : '(none)'}`,
  );
  console.log(`[MCP] Public URL: ${config.publicUrl}`);
  if (config.mcpEnabled) {
    console.log(`[MCP] Endpoint:   ${config.publicUrl}/mcp`);
  } else {
    console.log('[MCP] Endpoint:   (disabled via MCP_ENABLED=false)');
  }
  console.log(
    `[Auth] Loaded accounts from ${accountStore.getFilePath()} (apiKeys: ${accountSummary.apiKeys.enabled}/${accountSummary.apiKeys.total} enabled, oauthClients: ${accountSummary.oauthClients.enabled}/${accountSummary.oauthClients.total} enabled)`,
  );
  console.log(`[DB] Loaded databases from ${databaseManager.getFilePath()}`);
  console.log(`[Logs] Daily JSON logs directory: ${auditLogStore.getLogsDir()}`);
  if (config.admin.enabled) {
    console.log(`[Admin] Management UI: ${config.publicUrl}/admin`);
  }
  if (redis && config.redis) {
    console.log(
      `[Redis] Coordinator enabled (prefix: ${config.redis.prefix}, metadataCacheTtl: ${config.redis.cacheTtlSeconds}s)`,
    );
  }

  databaseManager.warmup();

  if (redis) {
    void publishLocalDbStatuses();
    setTimeout(() => void publishLocalDbStatuses(), 2_000).unref();
    heartbeatTimer = setInterval(() => {
      void publishLocalDbStatuses();
    }, 10_000);
    heartbeatTimer.unref();
  }
});

let isShuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`[MCP] Received ${signal}. Shutting down gracefully...`);

  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  setQueryLogSink(undefined);
  usageStatsStore.flush();

  if (redis) {
    await Promise.all(
      databaseManager.getLocalAllowedConnectionIds().map((id) => redis.clearDbStatus(id)),
    );
  }

  await databaseManager.closeAll();

  if (redis) {
    await redis.close();
    console.log('[Redis] Client connections closed.');
  }

  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
