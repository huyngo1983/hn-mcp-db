import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import express, { type Request, type Response, type NextFunction } from 'express';
import { loadAccountStore } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { loadConfig } from './config.js';
import { loadDatabaseManager, type McpProvider } from './db/index.js';
import { setQueryLogSink } from './db/logger.js';
import { registerMcpRoutes } from './mcp/index.js';
import { registerOAuthRoutes } from './oauth.js';
import { createRedisCoordinator } from './redis.js';

const config = loadConfig();
const accountStore = loadAccountStore();
const databaseManager = loadDatabaseManager(undefined, config.allowedProviders);
const redis = config.redis ? createRedisCoordinator(config.redis) : undefined;

function loadHtmlTemplate(filePath: string, label: string): string {
  if (!fs.existsSync(filePath)) {
    throw new Error(`${label} HTML template not found at "${filePath}".`);
  }
  return fs.readFileSync(filePath, 'utf8');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function replaceToken(template: string, token: string, value: string): string {
  return template.split(token).join(value);
}

const landingPageTemplate = loadHtmlTemplate(
  path.resolve(process.cwd(), 'data', 'landingPage.html'),
  'Landing page',
);
const notFoundPageTemplate = loadHtmlTemplate(
  path.resolve(process.cwd(), 'data', 'notFoundPage.html'),
  'Not-found page',
);

const ALL_PROVIDERS: readonly McpProvider[] = ['mssql', 'mongo', 'pg'];

async function publishLocalDbStatuses(): Promise<void> {
  if (!redis) {
    return;
  }
  const masked = databaseManager.getMaskedConfig();
  await Promise.all(
    ALL_PROVIDERS.map(async (provider) => {
      if (!databaseManager.isProviderAllowedByEnv(provider)) {
        return;
      }
      const entry = masked[provider];
      await redis.publishDbStatus(provider, {
        enabled: entry.enabled,
        connected: entry.status.connected,
        target: entry.status.target,
      });
    }),
  );
}

if (redis) {
  setQueryLogSink((entry) => redis.appendQueryLog(entry));
  accountStore.setOnChange(() => redis.publishReload({ scope: 'accounts' }));

  databaseManager.setOnChange(async (provider) => {
    await redis.invalidateProviderCache(provider);
    await redis.publishReload({ scope: 'databases', provider });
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
        databaseManager.reloadFromDisk(event.provider);
        console.log(
          `[DB] Reloaded databases from disk via Redis broadcast (provider: ${event.provider ?? 'all'})`,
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
  registerMcpRoutes(app, config, () => databaseManager.getClients(), accountStore, redis);
}

// Register Admin Management UI & APIs (/admin) when enabled
registerAdminRoutes(app, config, accountStore, databaseManager, undefined, redis);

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
  html = replaceToken(html, '{{PUBLIC_URL}}', escapeHtml(config.publicUrl));
  html = replaceToken(html, '{{MCP_ENDPOINT}}', escapeHtml(mcpEndpoint));
  html = replaceToken(html, '{{PROVIDERS_BADGES}}', providerBadges);
  html = replaceToken(html, '{{ADMIN_LINK_BLOCK}}', adminLinkBlock);
  html = replaceToken(html, '{{OAUTH_LINK_BLOCK}}', oauthLinkBlock);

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
  html = replaceToken(html, '{{REQUEST_METHOD}}', escapeHtml(req.method));
  html = replaceToken(html, '{{REQUEST_PATH}}', escapeHtml(req.path));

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

  console.log(`[MCP] Database MCP Server listening on http://${config.host}:${config.port}`);
  console.log(`[MCP] Allowed:    ${allowedLabel}`);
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

  if (redis) {
    setQueryLogSink(undefined);
    await Promise.all(
      ALL_PROVIDERS.filter((p) => databaseManager.isProviderAllowedByEnv(p)).map((p) =>
        redis.clearDbStatus(p),
      ),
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
