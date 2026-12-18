import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';
import { z } from 'zod';
import type { McpProvider } from '../db/index.js';
import { getClientIp } from '../lib/utils.js';

export interface McpAuthInfo {
  authType: 'api_key' | 'oauth';
  accountId: string;
  accountName: string;
  clientId?: string;
  allowedDatabases: string[];
}

export interface McpRequestContext extends McpAuthInfo {
  ip: string;
  forwardedFor?: string;
  userAgent: string;
  origin?: string;
}

export const databaseIdInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .optional()
  .describe(
    'Optional database ID (from list_databases). Required when multiple databases are available for this provider.',
  );

export function resolveProviderClient<T>(
  provider: McpProvider,
  clients: Map<string, T>,
  databaseId?: string,
): { client: T; databaseId: string } | { error: string } {
  const requestedId = databaseId?.trim();
  if (requestedId) {
    const found = clients.get(requestedId);
    if (!found) {
      return {
        error: `Database "${requestedId}" is not available. Call list_databases to see accessible databases.`,
      };
    }
    return { client: found, databaseId: requestedId };
  }

  if (clients.size === 1) {
    const first = clients.entries().next().value as [string, T];
    return { databaseId: first[0], client: first[1] };
  }

  if (clients.size > 1) {
    return {
      error: `Multiple ${provider} databases are available (${Array.from(clients.keys()).join(', ')}). Specify "databaseId" or call list_databases first.`,
    };
  }

  return {
    error: `No ${provider} databases are available for this account.`,
  };
}

const mcpRequestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function extractMcpRequestContext(req: Request, authInfo: McpAuthInfo): McpRequestContext {
  const rawForwardedFor = req.headers['x-forwarded-for'];
  const forwardedFor = Array.isArray(rawForwardedFor)
    ? rawForwardedFor.join(', ')
    : rawForwardedFor?.trim() || undefined;

  return {
    ip: getClientIp(req),
    forwardedFor,
    userAgent: req.get('user-agent') || 'unknown',
    origin: req.get('origin') || undefined,
    authType: authInfo.authType,
    accountId: authInfo.accountId,
    accountName: authInfo.accountName,
    clientId: authInfo.clientId,
    allowedDatabases: [...authInfo.allowedDatabases],
  };
}

export function runWithMcpRequestContext<T>(ctx: McpRequestContext, fn: () => T): T {
  return mcpRequestContextStorage.run(ctx, fn);
}

export function getMcpRequestContext(): McpRequestContext | undefined {
  return mcpRequestContextStorage.getStore();
}

export function logMcpToolCall(
  provider: string,
  tool: string,
  params?: Record<string, unknown>,
): void {
  const ctx = getMcpRequestContext();
  console.log(`[${provider}] ${tool}`, {
    ip: ctx?.ip ?? 'unknown',
    ...(ctx?.forwardedFor ? { forwardedFor: ctx.forwardedFor } : {}),
    userAgent: ctx?.userAgent ?? 'unknown',
    ...(ctx?.origin ? { origin: ctx.origin } : {}),
    auth: ctx?.authType ?? 'unknown',
    ...(ctx?.accountId ? { accountId: ctx.accountId } : {}),
    ...(ctx?.accountName ? { accountName: ctx.accountName } : {}),
    ...(ctx?.clientId ? { clientId: ctx.clientId } : {}),
    ...(params !== undefined ? { params } : {}),
  });
}
