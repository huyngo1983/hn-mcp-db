import 'dotenv/config';
import type { McpProvider } from '../db/index.js';
import type { OAuthConfig } from '../oauth.js';
import type { RedisConfig } from './redis.js';

export interface AdminConfig {
  enabled: boolean;
  password?: string;
}

export interface AppConfig {
  host: string;
  port: number;
  publicUrl: string;
  corsAllowedOrigins: Set<string>;
  mcpEnabled: boolean;
  allowedProviders: Set<McpProvider> | null;
  allowedDatabases: Set<string> | null;
  oauth: OAuthConfig;
  admin: AdminConfig;
  redis?: RedisConfig;
}

const PROVIDER_ALIASES: Record<string, McpProvider> = {
  mssql: 'mssql',
  'sql-server': 'mssql',
  sqlserver: 'mssql',
  sql: 'mssql',
  mongo: 'mongo',
  mongodb: 'mongo',
  'mongo-db': 'mongo',
  pg: 'pg',
  postgres: 'pg',
  postgresql: 'pg',
};

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parsePort(value: string | undefined, fallback: number, name: string): number {
  if (!value || !value.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid port value for ${name}: "${value}"`);
  }
  return parsed;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(normalized)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(normalized)) {
    return false;
  }
  throw new Error(`Invalid boolean value: "${value}"`);
}

function parseCsvSet(value: string | undefined, lowercase = false): Set<string> {
  if (!value || !value.trim()) {
    return new Set();
  }
  return new Set(
    value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
      .map((item) => (lowercase ? item.toLowerCase() : item)),
  );
}

function parseNonNegativeInt(value: string | undefined, fallback: number, name: string): number {
  if (!value || !value.trim()) {
    return fallback;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid non-negative integer value for ${name}: "${value}"`);
  }
  return parsed;
}

function parseAllowedProviders(raw: string | undefined): Set<McpProvider> | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  const entries = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);

  if (entries.length === 0) {
    return null;
  }

  if (entries.includes('none')) {
    if (entries.length > 1) {
      throw new Error(
        `Invalid MCP_ALLOWED_PROVIDERS: "none" cannot be combined with other providers ("${raw}").`,
      );
    }
    return new Set<McpProvider>();
  }

  const allowed = new Set<McpProvider>();
  for (const entry of entries) {
    const normalized = PROVIDER_ALIASES[entry];
    if (!normalized) {
      throw new Error(
        `Unsupported MCP_ALLOWED_PROVIDERS entry: "${entry}". Supported values: mssql, mongo, pg, none.`,
      );
    }
    allowed.add(normalized);
  }

  return allowed;
}

function parseAllowedDatabases(raw: string | undefined): Set<string> | null {
  if (!raw || !raw.trim()) {
    return null;
  }

  const entries = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

  if (entries.length === 0) {
    return null;
  }

  if (entries.some((item) => item.toLowerCase() === 'none')) {
    if (entries.length > 1) {
      throw new Error(
        `Invalid MCP_ALLOWED_DATABASES: "none" cannot be combined with other database IDs ("${raw}").`,
      );
    }
    return new Set<string>();
  }

  const allowed = new Set<string>();
  for (const entry of entries) {
    if (entry.length > 64 || !/^[a-zA-Z0-9._-]+$/.test(entry)) {
      throw new Error(
        `Invalid MCP_ALLOWED_DATABASES entry: "${entry}". Database IDs must be 1-64 chars matching [a-zA-Z0-9._-].`,
      );
    }
    allowed.add(entry);
  }

  return allowed;
}

export function loadConfig(): AppConfig {
  const rawPublicUrl = requireEnv('PUBLIC_URL').replace(/\/+$/, '');
  try {
    new URL(rawPublicUrl);
  } catch {
    throw new Error(`Invalid PUBLIC_URL: "${rawPublicUrl}"`);
  }

  const tokenSecret = requireEnv('OAUTH_TOKEN_SECRET');
  if (tokenSecret.length < 16) {
    console.warn('[WARN] OAUTH_TOKEN_SECRET should be at least 32 characters in production.');
  }

  const corsAllowedOrigins = parseCsvSet(process.env.CORS_ALLOWED_ORIGINS, false);
  corsAllowedOrigins.add('https://gemini.google.com');

  const mcpEnabled = parseBoolean(process.env.MCP_ENABLED, true);
  const allowedProviders = parseAllowedProviders(process.env.MCP_ALLOWED_PROVIDERS);
  const allowedDatabases = parseAllowedDatabases(process.env.MCP_ALLOWED_DATABASES);
  const adminEnabled = parseBoolean(process.env.ADMIN_UI_ENABLED, true);
  const adminPassword = adminEnabled ? requireEnv('ADMIN_PASSWORD') : undefined;

  const redisUrl = process.env.REDIS_URL?.trim() || undefined;
  const redis: RedisConfig | undefined = redisUrl
    ? {
        url: redisUrl,
        prefix: process.env.REDIS_PREFIX?.trim() || 'hn-mcp-db',
        cacheTtlSeconds: parseNonNegativeInt(
          process.env.REDIS_CACHE_TTL_SECONDS,
          60,
          'REDIS_CACHE_TTL_SECONDS',
        ),
      }
    : undefined;

  return {
    host: process.env.HOST?.trim() || '0.0.0.0',
    port: parsePort(process.env.PORT, 3100, 'PORT'),
    publicUrl: rawPublicUrl,
    corsAllowedOrigins,
    mcpEnabled,
    allowedProviders,
    allowedDatabases,
    oauth: {
      publicUrl: rawPublicUrl,
      tokenSecret,
    },
    admin: {
      enabled: adminEnabled,
      password: adminPassword,
    },
    ...(redis ? { redis } : {}),
  };
}
