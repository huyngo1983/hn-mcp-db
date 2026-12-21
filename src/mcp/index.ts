import type { Express, Request, Response, RequestHandler } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { ScopedMcpClients } from '../db/index.js';
import type { AccountStore } from '../lib/accounts.js';
import type { AppConfig } from '../lib/config.js';
import { isIpAllowed } from '../lib/ipFilter.js';
import type { RedisCoordinator } from '../lib/redis.js';
import type { UsageStatsStore } from '../lib/usageStats.js';
import { getClientIp } from '../lib/utils.js';
import { evaluateOAuthTokenForClient, verifyAccessToken } from '../oauth.js';
import {
  extractMcpRequestContext,
  getMcpRequestContext,
  logMcpToolCall,
  runWithMcpRequestContext,
  type McpAuthInfo,
} from './context.js';
import { registerMongodbTools } from './mongodb.js';
import { registerMssqlTools } from './mssql.js';
import { registerPgTools } from './pg.js';

export function createMcpServer(
  clients: ScopedMcpClients,
  redis?: RedisCoordinator,
  usageStats?: UsageStatsStore,
): McpServer {
  const server = new McpServer({
    name: 'database-mcp-server',
    version: '2.0.0',
  });

  if (clients.databases.length > 0) {
    server.registerTool(
      'list_databases',
      {
        title: 'List Accessible Databases',
        description:
          'List all database connections accessible to the current account (id, name, provider, description). Use the returned "id" as "databaseId" in provider tools when multiple databases exist.',
        inputSchema: {
          provider: z
            .enum(['mssql', 'mongo', 'pg'])
            .optional()
            .describe('Optional provider filter (mssql, mongo, or pg).'),
        },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      async ({ provider }) => {
        const startedAt = Date.now();
        logMcpToolCall('mcp', 'list_databases', { provider });
        const filtered = provider
          ? clients.databases.filter((db) => db.provider === provider)
          : clients.databases;
        if (usageStats) {
          const ctx = getMcpRequestContext();
          usageStats.record({
            tool: 'mcp.list_databases',
            accountId: ctx?.accountId,
            accountName: ctx?.accountName,
            status: 'ok',
            durationMs: Date.now() - startedAt,
          });
        }
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  count: filtered.length,
                  databases: filtered.map((db) => ({
                    id: db.id,
                    name: db.name,
                    provider: db.provider,
                    description: db.description,
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    );
  }

  if (clients.mssql.size > 0) {
    registerMssqlTools(server, clients.mssql, redis);
  }

  if (clients.mongo.size > 0) {
    registerMongodbTools(server, clients.mongo, redis);
  }

  if (clients.pg.size > 0) {
    registerPgTools(server, clients.pg, redis);
  }

  return server;
}

export function registerMcpRoutes(
  app: Express,
  config: AppConfig,
  getScopedClients: (allowedDatabases?: readonly string[]) => ScopedMcpClients,
  accountStore: AccountStore,
  redis?: RedisCoordinator,
  usageStats?: UsageStatsStore,
): void {
  // Bearer authentication + IP allowlist middleware for /mcp (supports API keys and OAuth access tokens)
  const authenticateMcpRequest: RequestHandler = (req, res, next) => {
    const wwwAuthenticateHeader = `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource"`;
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      res.setHeader('WWW-Authenticate', wwwAuthenticateHeader);
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Missing or invalid Authorization Bearer token.',
      });
      return;
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      res.setHeader('WWW-Authenticate', wwwAuthenticateHeader);
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Empty Bearer token.',
      });
      return;
    }

    const clientIp = getClientIp(req);

    // (a) API key check from AccountStore (constant-time via crypto.timingSafeEqual)
    const apiKeyAccount = accountStore.verifyApiKey(token);
    if (apiKeyAccount) {
      if (!isIpAllowed(clientIp, apiKeyAccount.allowedIps)) {
        console.warn(`[Auth] IP blocked for API key "${apiKeyAccount.id}" from ${clientIp}`);
        res.status(403).json({
          error: 'ip_not_allowed',
          error_description: 'Client IP is not permitted for this account.',
        });
        return;
      }

      res.locals.mcpAuth = {
        authType: 'api_key',
        accountId: apiKeyAccount.id,
        accountName: apiKeyAccount.name,
        allowedDatabases: [...apiKeyAccount.allowedDatabases],
      } satisfies McpAuthInfo;
      next();
      return;
    }

    // (b) Self-hosted OAuth 2.1 HMAC-SHA256 access token verification + active client check
    const oauthPayload = verifyAccessToken(token, config.oauth);
    if (oauthPayload) {
      const oauthClient = accountStore.findOAuthClient(oauthPayload.client_id);
      if (oauthClient) {
        const tokenStatus = evaluateOAuthTokenForClient(oauthPayload, oauthClient);
        if (!tokenStatus.valid) {
          res.setHeader('WWW-Authenticate', wwwAuthenticateHeader);
          res.status(401).json({
            error: 'invalid_token',
            error_description:
              tokenStatus.reason === 'revoked'
                ? 'Bearer token has been revoked.'
                : 'Bearer token is expired.',
          });
          return;
        }

        if (!isIpAllowed(clientIp, oauthClient.allowedIps)) {
          console.warn(
            `[Auth] IP blocked for OAuth client "${oauthClient.clientId}" from ${clientIp}`,
          );
          res.status(403).json({
            error: 'ip_not_allowed',
            error_description: 'Client IP is not permitted for this account.',
          });
          return;
        }

        res.locals.mcpAuth = {
          authType: 'oauth',
          accountId: oauthClient.clientId,
          accountName: oauthClient.name,
          clientId: oauthClient.clientId,
          allowedDatabases: [...oauthClient.allowedDatabases],
        } satisfies McpAuthInfo;
        next();
        return;
      }
    }

    res.setHeader('WWW-Authenticate', wwwAuthenticateHeader);
    res.status(401).json({
      error: 'invalid_token',
      error_description: 'Bearer token is invalid or expired.',
    });
  };

  // Log every incoming request to /mcp (method, JSON-RPC method, client IP, and User-Agent)
  app.use('/mcp', (req: Request, _res: Response, next) => {
    const rpcMethod =
      req.body &&
      typeof req.body === 'object' &&
      typeof (req.body as { method?: unknown }).method === 'string'
        ? (req.body as { method: string }).method
        : undefined;
    console.log('[MCP] Request /mcp', {
      method: req.method,
      ...(rpcMethod ? { rpcMethod } : {}),
      ip: getClientIp(req),
      userAgent: req.get('user-agent') || 'unknown',
    });
    next();
  });

  // Stateless Streamable HTTP MCP endpoint
  app.post('/mcp', authenticateMcpRequest, async (req: Request, res: Response) => {
    const authInfo = (res.locals.mcpAuth as McpAuthInfo | undefined) ?? {
      authType: 'api_key',
      accountId: 'unknown',
      accountName: 'unknown',
      allowedDatabases: [],
    };
    const scopedClients = getScopedClients(authInfo.allowedDatabases);
    const mcpServer = createMcpServer(scopedClients, redis, usageStats);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });

    const reqCtx = extractMcpRequestContext(req, authInfo);

    try {
      await runWithMcpRequestContext(reqCtx, async () => {
        await mcpServer.connect(transport);
        await transport.handleRequest(req, res, req.body);
      });
    } catch (error) {
      console.error('[MCP POST /mcp Error]', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: {
            code: -32603,
            message: 'Internal server error while handling MCP request.',
          },
          id: null,
        });
      }
    }
  });

  // Stateless mode: reject GET /mcp and DELETE /mcp with HTTP 405 JSON-RPC
  const methodNotAllowedHandler: RequestHandler = (_req, res) => {
    res.setHeader('Allow', 'POST');
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed. This MCP server runs in stateless mode; use POST /mcp.',
      },
      id: null,
    });
  };

  app.get('/mcp', methodNotAllowedHandler);
  app.delete('/mcp', methodNotAllowedHandler);
}
