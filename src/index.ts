import type http from 'node:http';
import express, { type Request, type Response, type NextFunction } from 'express';
import { loadAccountStore } from './accounts.js';
import { registerAdminRoutes } from './admin.js';
import { loadConfig } from './config.js';
import { loadDatabaseManager } from './db/index.js';
import { registerMcpRoutes } from './mcp/index.js';
import { registerOAuthRoutes } from './oauth.js';

const config = loadConfig();
const accountStore = loadAccountStore();
const databaseManager = loadDatabaseManager();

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

// Register self-hosted OAuth 2.1 + PKCE endpoints
registerOAuthRoutes(app, config.oauth, accountStore);

// Register Admin Management UI & APIs (/admin)
registerAdminRoutes(app, config, accountStore, databaseManager);

// Health endpoint for VPS / Docker / Nginx checks
app.get('/health', (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    ...databaseManager.getHealthStatus(),
  });
});

// Register stateless Streamable HTTP MCP endpoints (/mcp)
registerMcpRoutes(app, config, () => databaseManager.getClients(), accountStore);

// Start HTTP server and warm up enabled database connection pools
const httpServer: http.Server = app.listen(config.port, config.host, () => {
  const accountSummary = accountStore.getSummary();
  const enabledProviders = databaseManager.getEnabledProviders();
  console.log(`[MCP] Database MCP Server listening on http://${config.host}:${config.port}`);
  console.log(
    `[MCP] Providers:  ${enabledProviders.length > 0 ? enabledProviders.join(', ') : '(none)'}`,
  );
  console.log(`[MCP] Public URL: ${config.publicUrl}`);
  console.log(`[MCP] Endpoint:   ${config.publicUrl}/mcp`);
  console.log(
    `[Auth] Loaded accounts from ${accountStore.getFilePath()} (apiKeys: ${accountSummary.apiKeys.enabled}/${accountSummary.apiKeys.total} enabled, oauthClients: ${accountSummary.oauthClients.enabled}/${accountSummary.oauthClients.total} enabled)`,
  );
  console.log(`[DB] Loaded databases from ${databaseManager.getFilePath()}`);
  if (config.admin.enabled) {
    console.log(`[Admin] Management UI: ${config.publicUrl}/admin`);
  }

  databaseManager.warmup();
});

let isShuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`[MCP] Received ${signal}. Shutting down gracefully...`);

  await new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });

  await databaseManager.closeAll();

  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
