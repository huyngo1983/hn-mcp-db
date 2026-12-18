import type { Express, Request, Response, RequestHandler } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { MongoDbClient } from '../db/mongo.js';
import type { PostgresClient } from '../db/pg.js';
import type { SqlServerClient } from '../db/sql.js';
import type { AccountStore } from '../lib/accounts.js';
import type { AppConfig } from '../lib/config.js';
import type { RedisCoordinator } from '../lib/redis.js';
import { verifyAccessToken } from '../oauth.js';
import {
  extractMcpRequestContext,
  runWithMcpRequestContext,
  type McpAuthInfo,
} from './context.js';
import { registerMongodbTools } from './mongodb.js';
import { registerMssqlTools } from './mssql.js';
import { registerPgTools } from './pg.js';

export interface McpDataClients {
  sqlClient?: SqlServerClient;
  mongoClient?: MongoDbClient;
  pgClient?: PostgresClient;
}

export function createMcpServer(clients: McpDataClients, redis?: RedisCoordinator): McpServer {
  const server = new McpServer({
    name: 'database-mcp-server',
    version: '1.0.0',
  });

  if (clients.sqlClient) {
    registerMssqlTools(server, clients.sqlClient, redis);
  }

  if (clients.mongoClient) {
    registerMongodbTools(server, clients.mongoClient, redis);
  }

  if (clients.pgClient) {
    registerPgTools(server, clients.pgClient, redis);
  }

  return server;
}

export function registerMcpRoutes(
  app: Express,
  config: AppConfig,
  getClients: () => McpDataClients,
  accountStore: AccountStore,
  redis?: RedisCoordinator,
): void {
  // Bearer authentication middleware for /mcp (supports API keys and OAuth access tokens)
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

    // (a) API key check from AccountStore (constant-time via crypto.timingSafeEqual)
    const apiKeyAccount = accountStore.verifyApiKey(token);
    if (apiKeyAccount) {
      res.locals.mcpAuth = {
        authType: 'api_key',
        accountId: apiKeyAccount.id,
        accountName: apiKeyAccount.name,
      } satisfies McpAuthInfo;
      next();
      return;
    }

    // (b) Self-hosted OAuth 2.1 HMAC-SHA256 access token verification + active client check
    const oauthPayload = verifyAccessToken(token, config.oauth);
    if (oauthPayload) {
      const oauthClient = accountStore.findOAuthClient(oauthPayload.client_id);
      if (oauthClient) {
        res.locals.mcpAuth = {
          authType: 'oauth',
          accountId: oauthClient.clientId,
          accountName: oauthClient.name,
          clientId: oauthClient.clientId,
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

  // Stateless Streamable HTTP MCP endpoint
  app.post('/mcp', authenticateMcpRequest, async (req: Request, res: Response) => {
    const mcpServer = createMcpServer(getClients(), redis);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on('close', () => {
      void transport.close().catch(() => undefined);
      void mcpServer.close().catch(() => undefined);
    });

    const authInfo = (res.locals.mcpAuth as McpAuthInfo | undefined) ?? {
      authType: 'api_key',
      accountId: 'unknown',
      accountName: 'unknown',
    };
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
