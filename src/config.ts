import 'dotenv/config';
import type { OAuthConfig } from './oauth.js';

export interface AdminConfig {
  enabled: boolean;
  password?: string;
}

export interface AppConfig {
  host: string;
  port: number;
  publicUrl: string;
  corsAllowedOrigins: Set<string>;
  oauth: OAuthConfig;
  admin: AdminConfig;
}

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

  const adminEnabled = parseBoolean(process.env.ADMIN_UI_ENABLED, true);
  const adminPassword = adminEnabled ? requireEnv('ADMIN_PASSWORD') : undefined;

  return {
    host: process.env.HOST?.trim() || '0.0.0.0',
    port: parsePort(process.env.PORT, 3100, 'PORT'),
    publicUrl: rawPublicUrl,
    corsAllowedOrigins,
    oauth: {
      publicUrl: rawPublicUrl,
      tokenSecret,
    },
    admin: {
      enabled: adminEnabled,
      password: adminPassword,
    },
  };
}
