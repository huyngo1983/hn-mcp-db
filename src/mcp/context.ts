import { AsyncLocalStorage } from 'node:async_hooks';
import type { Request } from 'express';
import { getClientIp } from '../lib/utils.js';

export interface McpAuthInfo {
  authType: 'api_key' | 'oauth';
  accountId: string;
  accountName: string;
  clientId?: string;
}

export interface McpRequestContext extends McpAuthInfo {
  ip: string;
  forwardedFor?: string;
  userAgent: string;
  origin?: string;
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
