import path from 'node:path';
import { z } from 'zod';
import {
  generateRandomHex,
  hashApprovalPassword,
  isApprovalPasswordHash,
  timingSafeEqualString,
  verifyApprovalPasswordHash,
} from './crypto.js';
import { isValidIpOrCidr } from './ipFilter.js';
import {
  formatZodIssues,
  maskSecret,
  readJsonFileOrThrow,
  truncateString,
  writeJsonFileAtomically,
} from './utils.js';

export const OAUTH_CLIENT_MAX_LOGS = 50;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
export const MIN_ACCESS_TOKEN_TTL_SECONDS = 60; // 1 minute
export const MAX_ACCESS_TOKEN_TTL_SECONDS = 30 * 24 * 3600; // 30 days
export const MIN_REFRESH_TOKEN_TTL_SECONDS = 300; // 5 minutes
export const MAX_REFRESH_TOKEN_TTL_SECONDS = 365 * 24 * 3600; // 365 days

/**
 * Validates that a redirect URI uses HTTPS or HTTP on localhost/loopback.
 */
export function isValidRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === 'https:') {
      return true;
    }
    if (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class AccountValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountValidationError';
  }
}

export class AccountConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountConflictError';
  }
}

export class AccountNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccountNotFoundError';
  }
}

const allowedDatabasesSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, 'Database ID cannot be empty')
      .max(64, 'Database ID must be at most 64 characters')
      .regex(/^[a-zA-Z0-9._-]+$/, 'Database ID may only contain letters, numbers, ".", "_", and "-"'),
  )
  .optional()
  .default([])
  .transform((items) => Array.from(new Set(items)));

const allowedIpsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, 'IP rule cannot be empty')
      .refine(isValidIpOrCidr, {
        message: 'Each allowedIps entry must be a valid IPv4/IPv6 address or CIDR range',
      }),
  )
  .optional()
  .default([])
  .transform((items) => Array.from(new Set(items)));

export const ApiKeyAccountSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1, 'API key id is required')
    .max(100, 'API key id must be at most 100 characters')
    .regex(/^[a-zA-Z0-9._-]+$/, 'API key id may only contain letters, numbers, ".", "_", and "-"'),
  name: z
    .string()
    .trim()
    .min(1, 'API key name is required')
    .max(200, 'API key name must be at most 200 characters'),
  key: z
    .string()
    .trim()
    .min(16, 'API key must be at least 16 characters')
    .max(512, 'API key must be at most 512 characters'),
  enabled: z.boolean().default(true),
  expiresAt: z
    .string()
    .trim()
    .refine((v) => !Number.isNaN(Date.parse(v)), {
      message: 'expiresAt must be a valid ISO-8601 date string',
    })
    .nullable()
    .optional()
    .default(null),
  allowedDatabases: allowedDatabasesSchema,
  allowedIps: allowedIpsSchema,
});

const optionalClientSecretSchema = z.preprocess((val) => {
  if (typeof val === 'string' && val.trim() === '') {
    return null;
  }
  return val;
}, z.string().trim().min(1, 'clientSecret must not be empty when provided').max(512).nullable().optional().default(null));

const RawApprovalPasswordSchema = z
  .string()
  .min(6, 'approvalPassword must be at least 6 characters')
  .max(256, 'approvalPassword must be at most 256 characters');

export const OAuthClientAuthLogSchema = z.object({
  timestamp: z.string().trim().min(1),
  event: z.enum(['authorize', 'token', 'refresh']),
  status: z.enum(['ok', 'denied', 'failed']),
  ip: z.string().trim().max(128).default('unknown'),
  domain: z.string().trim().max(255).default(''),
  userAgent: z.string().trim().max(300).default('unknown'),
  redirectUri: z.string().trim().max(500).optional(),
  scope: z.string().trim().max(256).optional(),
  reason: z.string().trim().max(300).optional(),
});

export type OAuthClientAuthLog = z.infer<typeof OAuthClientAuthLogSchema>;

export interface RecordOAuthClientAuthLogInput {
  event: 'authorize' | 'token' | 'refresh';
  status: 'ok' | 'denied' | 'failed';
  ip: string;
  domain: string;
  userAgent: string;
  redirectUri?: string;
  scope?: string;
  reason?: string;
  timestamp?: string;
}

export const OAuthClientAccountSchema = z.object({
  clientId: z
    .string()
    .trim()
    .min(1, 'OAuth clientId is required')
    .max(128, 'OAuth clientId must be at most 128 characters')
    .regex(/^[a-zA-Z0-9._-]+$/, 'OAuth clientId may only contain letters, numbers, ".", "_", and "-"'),
  clientSecret: optionalClientSecretSchema,
  name: z
    .string()
    .trim()
    .min(1, 'OAuth client name is required')
    .max(200, 'OAuth client name must be at most 200 characters'),
  approvalPassword: RawApprovalPasswordSchema,
  enabled: z.boolean().default(true),
  redirectUris: z
    .array(
      z.string().trim().refine(isValidRedirectUri, {
        message: 'Each redirectUri must be HTTPS or localhost',
      }),
    )
    .optional()
    .default([]),
  scopes: z
    .array(z.string().trim().min(1).max(64))
    .min(1, 'OAuth client scopes must contain at least one scope')
    .optional()
    .default(['mcp:read']),
  accessTokenTtlSeconds: z.preprocess(
    (val) => (val === null ? 0 : val),
    z
      .number()
      .int('accessTokenTtlSeconds must be an integer')
      .refine(
        (v) =>
          v === 0 || (v >= MIN_ACCESS_TOKEN_TTL_SECONDS && v <= MAX_ACCESS_TOKEN_TTL_SECONDS),
        {
          message: `accessTokenTtlSeconds must be 0 (never expires) or between ${MIN_ACCESS_TOKEN_TTL_SECONDS} and ${MAX_ACCESS_TOKEN_TTL_SECONDS} seconds`,
        },
      )
      .optional()
      .default(DEFAULT_ACCESS_TOKEN_TTL_SECONDS),
  ),
  refreshTokenTtlSeconds: z.preprocess(
    (val) => (val === null ? 0 : val),
    z
      .number()
      .int('refreshTokenTtlSeconds must be an integer')
      .refine(
        (v) =>
          v === 0 || (v >= MIN_REFRESH_TOKEN_TTL_SECONDS && v <= MAX_REFRESH_TOKEN_TTL_SECONDS),
        {
          message: `refreshTokenTtlSeconds must be 0 (never expires) or between ${MIN_REFRESH_TOKEN_TTL_SECONDS} and ${MAX_REFRESH_TOKEN_TTL_SECONDS} seconds`,
        },
      )
      .optional()
      .default(DEFAULT_REFRESH_TOKEN_TTL_SECONDS),
  ),
  tokenVersion: z
    .number()
    .int('tokenVersion must be an integer')
    .min(1, 'tokenVersion must be at least 1')
    .optional()
    .default(1),
  tokensRevokedAt: z
    .string()
    .trim()
    .refine((v) => !Number.isNaN(Date.parse(v)), {
      message: 'tokensRevokedAt must be a valid ISO-8601 date string',
    })
    .nullable()
    .optional()
    .default(null),
  allowedDatabases: allowedDatabasesSchema,
  allowedIps: allowedIpsSchema,
  logs: z.array(OAuthClientAuthLogSchema).optional().default([]),
}).superRefine((client, ctx) => {
  if (client.refreshTokenTtlSeconds === 0) {
    return;
  }
  if (client.accessTokenTtlSeconds === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['refreshTokenTtlSeconds'],
      message: 'refreshTokenTtlSeconds must be 0 (never expires) when accessTokenTtlSeconds is 0',
    });
    return;
  }
  if (client.refreshTokenTtlSeconds < client.accessTokenTtlSeconds) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['refreshTokenTtlSeconds'],
      message: 'refreshTokenTtlSeconds must be greater than or equal to accessTokenTtlSeconds',
    });
  }
});

export const AccountsDataSchema = z.object({
  apiKeys: z.array(ApiKeyAccountSchema).default([]),
  oauthClients: z.array(OAuthClientAccountSchema).default([]),
});

export type ApiKeyAccount = z.infer<typeof ApiKeyAccountSchema>;
export type OAuthClientAccount = z.infer<typeof OAuthClientAccountSchema>;
export type AccountsData = z.infer<typeof AccountsDataSchema>;

export interface MaskedApiKeyAccount {
  id: string;
  name: string;
  keyMasked: string;
  enabled: boolean;
  expiresAt: string | null;
  allowedDatabases: string[];
  allowedIps: string[];
}

export interface MaskedOAuthClientAccount {
  clientId: string;
  name: string;
  hasClientSecret: boolean;
  clientSecretMasked: string | null;
  enabled: boolean;
  redirectUris: string[];
  scopes: string[];
  accessTokenTtlSeconds: number;
  refreshTokenTtlSeconds: number;
  tokenVersion: number;
  tokensRevokedAt: string | null;
  allowedDatabases: string[];
  allowedIps: string[];
  logs: OAuthClientAuthLog[];
}

export interface AccountsSummary {
  apiKeys: {
    total: number;
    enabled: number;
  };
  oauthClients: {
    total: number;
    enabled: number;
  };
}

export interface CreateApiKeyInput {
  id: string;
  name: string;
  key?: string;
  enabled?: boolean;
  expiresAt?: string | null;
  allowedDatabases?: string[];
  allowedIps?: string[];
}

export interface UpdateApiKeyPatch {
  name?: string;
  key?: string;
  rotateKey?: boolean;
  enabled?: boolean;
  expiresAt?: string | null;
  allowedDatabases?: string[];
  allowedIps?: string[];
}

export interface CreateOAuthClientInput {
  clientId: string;
  name: string;
  approvalPassword: string;
  clientSecret?: string | null;
  generateSecret?: boolean;
  enabled?: boolean;
  redirectUris?: string[];
  scopes?: string[];
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  allowedDatabases?: string[];
  allowedIps?: string[];
}

export interface UpdateOAuthClientPatch {
  name?: string;
  approvalPassword?: string;
  clientSecret?: string | null;
  generateSecret?: boolean;
  enabled?: boolean;
  redirectUris?: string[];
  scopes?: string[];
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  allowedDatabases?: string[];
  allowedIps?: string[];
}

/**
 * Validates and enforces uniqueness constraints across all accounts.
 */
export function validateAccountsData(raw: unknown): AccountsData {
  const parsed = AccountsDataSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AccountValidationError(`Invalid accounts data: ${formatZodIssues(parsed.error.issues)}`);
  }

  const data = parsed.data;
  const seenApiKeyIds = new Set<string>();
  const seenApiKeys = new Set<string>();
  for (const entry of data.apiKeys) {
    if (seenApiKeyIds.has(entry.id)) {
      throw new AccountConflictError(`Duplicate API key id: "${entry.id}"`);
    }
    seenApiKeyIds.add(entry.id);

    if (seenApiKeys.has(entry.key)) {
      throw new AccountConflictError(`Duplicate API key secret value for id "${entry.id}"`);
    }
    seenApiKeys.add(entry.key);
  }

  const seenClientIds = new Set<string>();
  for (const client of data.oauthClients) {
    if (seenClientIds.has(client.clientId)) {
      throw new AccountConflictError(`Duplicate OAuth clientId: "${client.clientId}"`);
    }
    seenClientIds.add(client.clientId);
  }

  return data;
}

function isApiKeyExpired(account: ApiKeyAccount, nowMs = Date.now()): boolean {
  if (account.expiresAt === null) {
    return false;
  }
  const expiresMs = Date.parse(account.expiresAt);
  return Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

/**
 * Thread-safe (serialized write) store backed by data/accounts.json with atomic writes.
 */
export class AccountStore {
  private readonly filePath: string;
  private data: AccountsData;
  private writeChain: Promise<void> = Promise.resolve();
  private onChangeHandler?: () => void | Promise<void>;

  constructor(filePath: string, initialData: AccountsData) {
    this.filePath = filePath;
    this.data = initialData;
  }

  setOnChange(handler: () => void | Promise<void>): void {
    this.onChangeHandler = handler;
  }

  private notifyChange(): void {
    if (!this.onChangeHandler) {
      return;
    }
    void Promise.resolve(this.onChangeHandler()).catch((err: unknown) => {
      console.error('[Auth] onChange hook error:', err);
    });
  }

  reloadFromDisk(): AccountsSummary {
    const validated = readAndMigrateAccountsFile(this.filePath);
    this.data = validated;
    return this.getSummary();
  }

  getFilePath(): string {
    return this.filePath;
  }

  getSummary(): AccountsSummary {
    return {
      apiKeys: {
        total: this.data.apiKeys.length,
        enabled: this.data.apiKeys.filter((item) => item.enabled && !isApiKeyExpired(item)).length,
      },
      oauthClients: {
        total: this.data.oauthClients.length,
        enabled: this.data.oauthClients.filter((item) => item.enabled).length,
      },
    };
  }

  verifyApiKey(candidateKey: string): ApiKeyAccount | null {
    const trimmed = candidateKey.trim();
    if (!trimmed) {
      return null;
    }

    const nowMs = Date.now();
    for (const account of this.data.apiKeys) {
      if (!account.enabled || isApiKeyExpired(account, nowMs)) {
        continue;
      }
      if (timingSafeEqualString(trimmed, account.key)) {
        return account;
      }
    }
    return null;
  }

  findOAuthClient(clientId: string): OAuthClientAccount | null {
    const trimmed = clientId.trim();
    if (!trimmed) {
      return null;
    }
    const client = this.data.oauthClients.find((item) => item.clientId === trimmed);
    if (!client || !client.enabled) {
      return null;
    }
    return client;
  }

  verifyOAuthClientSecret(client: OAuthClientAccount, candidateSecret: string): boolean {
    if (!client.clientSecret) {
      return true;
    }
    if (!candidateSecret) {
      return false;
    }
    return timingSafeEqualString(candidateSecret, client.clientSecret);
  }

  verifyOAuthApprovalPassword(client: OAuthClientAccount, candidatePassword: string): boolean {
    if (!candidatePassword) {
      return false;
    }
    return verifyApprovalPasswordHash(candidatePassword, client.approvalPassword);
  }

  isRedirectUriAllowed(client: OAuthClientAccount, redirectUri: string): boolean {
    if (!isValidRedirectUri(redirectUri)) {
      return false;
    }
    if (client.redirectUris.length === 0) {
      return true;
    }
    return client.redirectUris.includes(redirectUri);
  }

  listMaskedAccounts(): {
    apiKeys: MaskedApiKeyAccount[];
    oauthClients: MaskedOAuthClientAccount[];
  } {
    return {
      apiKeys: this.data.apiKeys.map((item) => ({
        id: item.id,
        name: item.name,
        keyMasked: maskSecret(item.key),
        enabled: item.enabled,
        expiresAt: item.expiresAt,
        allowedDatabases: [...item.allowedDatabases],
        allowedIps: [...item.allowedIps],
      })),
      oauthClients: this.data.oauthClients.map((client) => ({
        clientId: client.clientId,
        name: client.name,
        hasClientSecret: Boolean(client.clientSecret),
        clientSecretMasked: client.clientSecret ? maskSecret(client.clientSecret) : null,
        enabled: client.enabled,
        redirectUris: [...client.redirectUris],
        scopes: [...client.scopes],
        accessTokenTtlSeconds: client.accessTokenTtlSeconds,
        refreshTokenTtlSeconds: client.refreshTokenTtlSeconds,
        tokenVersion: client.tokenVersion,
        tokensRevokedAt: client.tokensRevokedAt,
        allowedDatabases: [...client.allowedDatabases],
        allowedIps: [...client.allowedIps],
        logs: client.logs.map((entry) => ({ ...entry })),
      })),
    };
  }

  private enqueueWrite<T>(mutator: (draft: AccountsData) => { nextData: unknown; result: T }): Promise<T> {
    const task = this.writeChain.then(() => {
      const cloned: AccountsData = {
        apiKeys: this.data.apiKeys.map((item) => ({
          ...item,
          allowedDatabases: [...item.allowedDatabases],
          allowedIps: [...item.allowedIps],
        })),
        oauthClients: this.data.oauthClients.map((item) => ({
          ...item,
          redirectUris: [...item.redirectUris],
          scopes: [...item.scopes],
          allowedDatabases: [...item.allowedDatabases],
          allowedIps: [...item.allowedIps],
          logs: item.logs.map((entry) => ({ ...entry })),
        })),
      };

      const { nextData, result } = mutator(cloned);
      const validated = validateAccountsData(nextData);

      writeJsonFileAtomically(this.filePath, validated);

      this.data = validated;
      this.notifyChange();
      return result;
    });

    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );

    return task;
  }

  async createApiKey(input: CreateApiKeyInput): Promise<ApiKeyAccount> {
    return this.enqueueWrite((draft) => {
      const id = input.id.trim();
      if (draft.apiKeys.some((item) => item.id === id)) {
        throw new AccountConflictError(`API key id "${id}" already exists.`);
      }

      const key =
        input.key && input.key.trim().length > 0
          ? input.key.trim()
          : generateRandomHex(32);

      const candidate = ApiKeyAccountSchema.safeParse({
        id,
        name: input.name,
        key,
        enabled: input.enabled ?? true,
        expiresAt: input.expiresAt ?? null,
        allowedDatabases: input.allowedDatabases ?? [],
        allowedIps: input.allowedIps ?? [],
      });
      if (!candidate.success) {
        throw new AccountValidationError(formatZodIssues(candidate.error.issues));
      }

      draft.apiKeys.push(candidate.data);
      return { nextData: draft, result: candidate.data };
    });
  }

  async updateApiKey(
    id: string,
    patch: UpdateApiKeyPatch,
  ): Promise<{ account: MaskedApiKeyAccount; rotatedKey?: string }> {
    return this.enqueueWrite((draft) => {
      const index = draft.apiKeys.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new AccountNotFoundError(`API key "${id}" was not found.`);
      }

      const existing = draft.apiKeys[index];
      let nextKey = existing.key;
      let rotatedKey: string | undefined;

      if (patch.rotateKey) {
        nextKey = generateRandomHex(32);
        rotatedKey = nextKey;
      } else if (patch.key !== undefined && patch.key.trim() !== '') {
        nextKey = patch.key.trim();
        rotatedKey = nextKey;
      }

      const candidate = ApiKeyAccountSchema.safeParse({
        id: existing.id,
        name: patch.name !== undefined ? patch.name : existing.name,
        key: nextKey,
        enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
        expiresAt: patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
        allowedDatabases:
          patch.allowedDatabases !== undefined ? patch.allowedDatabases : existing.allowedDatabases,
        allowedIps: patch.allowedIps !== undefined ? patch.allowedIps : existing.allowedIps,
      });
      if (!candidate.success) {
        throw new AccountValidationError(formatZodIssues(candidate.error.issues));
      }

      draft.apiKeys[index] = candidate.data;
      return {
        nextData: draft,
        result: {
          account: {
            id: candidate.data.id,
            name: candidate.data.name,
            keyMasked: maskSecret(candidate.data.key),
            enabled: candidate.data.enabled,
            expiresAt: candidate.data.expiresAt,
            allowedDatabases: [...candidate.data.allowedDatabases],
            allowedIps: [...candidate.data.allowedIps],
          },
          ...(rotatedKey ? { rotatedKey } : {}),
        },
      };
    });
  }

  async deleteApiKey(id: string): Promise<void> {
    return this.enqueueWrite((draft) => {
      const index = draft.apiKeys.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new AccountNotFoundError(`API key "${id}" was not found.`);
      }
      draft.apiKeys.splice(index, 1);
      return { nextData: draft, result: undefined };
    });
  }

  async createOAuthClient(input: CreateOAuthClientInput): Promise<OAuthClientAccount> {
    return this.enqueueWrite((draft) => {
      const clientId = input.clientId.trim();
      if (draft.oauthClients.some((item) => item.clientId === clientId)) {
        throw new AccountConflictError(`OAuth client "${clientId}" already exists.`);
      }

      let clientSecret: string | null = null;
      if (input.generateSecret) {
        clientSecret = generateRandomHex(32);
      } else if (input.clientSecret !== undefined && input.clientSecret !== null && input.clientSecret.trim() !== '') {
        clientSecret = input.clientSecret.trim();
      }

      const rawPasswordCheck = RawApprovalPasswordSchema.safeParse(input.approvalPassword);
      if (!rawPasswordCheck.success) {
        throw new AccountValidationError(formatZodIssues(rawPasswordCheck.error.issues));
      }
      const storedApprovalPassword = isApprovalPasswordHash(rawPasswordCheck.data)
        ? rawPasswordCheck.data
        : hashApprovalPassword(rawPasswordCheck.data);

      const candidate = OAuthClientAccountSchema.safeParse({
        clientId,
        clientSecret,
        name: input.name,
        approvalPassword: storedApprovalPassword,
        enabled: input.enabled ?? true,
        redirectUris: input.redirectUris ?? [],
        scopes: input.scopes && input.scopes.length > 0 ? input.scopes : ['mcp:read'],
        accessTokenTtlSeconds: input.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS,
        refreshTokenTtlSeconds: input.refreshTokenTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS,
        tokenVersion: 1,
        tokensRevokedAt: null,
        allowedDatabases: input.allowedDatabases ?? [],
        allowedIps: input.allowedIps ?? [],
        logs: [],
      });
      if (!candidate.success) {
        throw new AccountValidationError(formatZodIssues(candidate.error.issues));
      }

      draft.oauthClients.push(candidate.data);
      return { nextData: draft, result: candidate.data };
    });
  }

  async updateOAuthClient(
    clientId: string,
    patch: UpdateOAuthClientPatch,
  ): Promise<{ client: MaskedOAuthClientAccount; generatedSecret?: string }> {
    return this.enqueueWrite((draft) => {
      const index = draft.oauthClients.findIndex((item) => item.clientId === clientId);
      if (index === -1) {
        throw new AccountNotFoundError(`OAuth client "${clientId}" was not found.`);
      }

      const existing = draft.oauthClients[index];
      let nextSecret = existing.clientSecret;
      let generatedSecret: string | undefined;

      if (patch.generateSecret) {
        nextSecret = generateRandomHex(32);
        generatedSecret = nextSecret;
      } else if (patch.clientSecret !== undefined) {
        if (patch.clientSecret === null || patch.clientSecret.trim() === '') {
          nextSecret = null;
        } else {
          nextSecret = patch.clientSecret.trim();
          generatedSecret = nextSecret;
        }
      }

      let nextApprovalPassword = existing.approvalPassword;
      if (patch.approvalPassword !== undefined && patch.approvalPassword !== '') {
        const rawPasswordCheck = RawApprovalPasswordSchema.safeParse(patch.approvalPassword);
        if (!rawPasswordCheck.success) {
          throw new AccountValidationError(formatZodIssues(rawPasswordCheck.error.issues));
        }
        nextApprovalPassword = isApprovalPasswordHash(rawPasswordCheck.data)
          ? rawPasswordCheck.data
          : hashApprovalPassword(rawPasswordCheck.data);
      }

      const candidate = OAuthClientAccountSchema.safeParse({
        clientId: existing.clientId,
        clientSecret: nextSecret,
        name: patch.name !== undefined ? patch.name : existing.name,
        approvalPassword: nextApprovalPassword,
        enabled: patch.enabled !== undefined ? patch.enabled : existing.enabled,
        redirectUris: patch.redirectUris !== undefined ? patch.redirectUris : existing.redirectUris,
        scopes:
          patch.scopes !== undefined
            ? patch.scopes.length > 0
              ? patch.scopes
              : ['mcp:read']
            : existing.scopes,
        accessTokenTtlSeconds:
          patch.accessTokenTtlSeconds !== undefined
            ? patch.accessTokenTtlSeconds
            : existing.accessTokenTtlSeconds,
        refreshTokenTtlSeconds:
          patch.refreshTokenTtlSeconds !== undefined
            ? patch.refreshTokenTtlSeconds
            : existing.refreshTokenTtlSeconds,
        tokenVersion: existing.tokenVersion,
        tokensRevokedAt: existing.tokensRevokedAt,
        allowedDatabases:
          patch.allowedDatabases !== undefined ? patch.allowedDatabases : existing.allowedDatabases,
        allowedIps: patch.allowedIps !== undefined ? patch.allowedIps : existing.allowedIps,
        logs: existing.logs,
      });
      if (!candidate.success) {
        throw new AccountValidationError(formatZodIssues(candidate.error.issues));
      }

      draft.oauthClients[index] = candidate.data;
      return {
        nextData: draft,
        result: {
          client: {
            clientId: candidate.data.clientId,
            name: candidate.data.name,
            hasClientSecret: Boolean(candidate.data.clientSecret),
            clientSecretMasked: candidate.data.clientSecret ? maskSecret(candidate.data.clientSecret) : null,
            enabled: candidate.data.enabled,
            redirectUris: [...candidate.data.redirectUris],
            scopes: [...candidate.data.scopes],
            accessTokenTtlSeconds: candidate.data.accessTokenTtlSeconds,
            refreshTokenTtlSeconds: candidate.data.refreshTokenTtlSeconds,
            tokenVersion: candidate.data.tokenVersion,
            tokensRevokedAt: candidate.data.tokensRevokedAt,
            allowedDatabases: [...candidate.data.allowedDatabases],
            allowedIps: [...candidate.data.allowedIps],
            logs: candidate.data.logs.map((entry) => ({ ...entry })),
          },
          ...(generatedSecret ? { generatedSecret } : {}),
        },
      };
    });
  }

  async deleteOAuthClient(clientId: string): Promise<void> {
    return this.enqueueWrite((draft) => {
      const index = draft.oauthClients.findIndex((item) => item.clientId === clientId);
      if (index === -1) {
        throw new AccountNotFoundError(`OAuth client "${clientId}" was not found.`);
      }
      draft.oauthClients.splice(index, 1);
      return { nextData: draft, result: undefined };
    });
  }

  async recordOAuthClientAuthLog(
    clientId: string,
    input: RecordOAuthClientAuthLogInput,
  ): Promise<void> {
    const trimmedClientId = clientId.trim();
    if (!trimmedClientId) {
      return;
    }

    const entryCandidate = OAuthClientAuthLogSchema.safeParse({
      timestamp: input.timestamp || new Date().toISOString(),
      event: input.event,
      status: input.status,
      ip: truncateString(input.ip || 'unknown', 128),
      domain: truncateString(input.domain || '', 255),
      userAgent: truncateString(input.userAgent || 'unknown', 250),
      ...(input.redirectUri !== undefined
        ? { redirectUri: truncateString(input.redirectUri, 500) }
        : {}),
      ...(input.scope !== undefined ? { scope: truncateString(input.scope, 256) } : {}),
      ...(input.reason !== undefined ? { reason: truncateString(input.reason, 300) } : {}),
    });
    if (!entryCandidate.success) {
      return;
    }

    try {
      await this.enqueueWrite((draft) => {
        let baseData: AccountsData = draft;
        try {
          baseData = readAccountsFile(this.filePath);
        } catch {
          // Fall back to in-memory draft if disk read fails
        }

        const index = baseData.oauthClients.findIndex((item) => item.clientId === trimmedClientId);
        if (index === -1) {
          return { nextData: baseData, result: undefined };
        }

        const target = baseData.oauthClients[index];
        const nextLogs = [entryCandidate.data, ...target.logs].slice(0, OAUTH_CLIENT_MAX_LOGS);
        const nextOAuthClients = [...baseData.oauthClients];
        nextOAuthClients[index] = { ...target, logs: nextLogs };

        return {
          nextData: {
            ...baseData,
            oauthClients: nextOAuthClients,
          },
          result: undefined,
        };
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Auth] Could not persist OAuth auth log for "${trimmedClientId}" (${msg}).`);
    }
  }

  async revokeOAuthClientTokens(clientId: string): Promise<{ client: MaskedOAuthClientAccount }> {
    return this.enqueueWrite((draft) => {
      const index = draft.oauthClients.findIndex((item) => item.clientId === clientId);
      if (index === -1) {
        throw new AccountNotFoundError(`OAuth client "${clientId}" was not found.`);
      }
      const existing = draft.oauthClients[index];
      const updated: OAuthClientAccount = {
        ...existing,
        tokenVersion: existing.tokenVersion + 1,
        tokensRevokedAt: new Date().toISOString(),
      };
      draft.oauthClients[index] = updated;
      return {
        nextData: draft,
        result: {
          client: {
            clientId: updated.clientId,
            name: updated.name,
            hasClientSecret: Boolean(updated.clientSecret),
            clientSecretMasked: updated.clientSecret ? maskSecret(updated.clientSecret) : null,
            enabled: updated.enabled,
            redirectUris: [...updated.redirectUris],
            scopes: [...updated.scopes],
            accessTokenTtlSeconds: updated.accessTokenTtlSeconds,
            refreshTokenTtlSeconds: updated.refreshTokenTtlSeconds,
            tokenVersion: updated.tokenVersion,
            tokensRevokedAt: updated.tokensRevokedAt,
            allowedDatabases: [...updated.allowedDatabases],
            allowedIps: [...updated.allowedIps],
            logs: updated.logs.map((entry) => ({ ...entry })),
          },
        },
      };
    });
  }

  async clearOAuthClientLogs(clientId: string): Promise<void> {
    return this.enqueueWrite((draft) => {
      const index = draft.oauthClients.findIndex((item) => item.clientId === clientId);
      if (index === -1) {
        throw new AccountNotFoundError(`OAuth client "${clientId}" was not found.`);
      }
      draft.oauthClients[index] = {
        ...draft.oauthClients[index],
        logs: [],
      };
      return { nextData: draft, result: undefined };
    });
  }
}

export function getDefaultAccountsFilePath(): string {
  return path.resolve(process.cwd(), 'data', 'accounts.json');
}

function readAccountsFile(filePath: string): AccountsData {
  const parsedJson = readJsonFileOrThrow(
    filePath,
    'Accounts',
    'Copy data/accounts.example.json to data/accounts.json and configure your accounts.',
  );
  return validateAccountsData(parsedJson);
}

function readAndMigrateAccountsFile(filePath: string): AccountsData {
  const validated = readAccountsFile(filePath);
  let migratedCount = 0;

  const normalized: AccountsData = {
    apiKeys: validated.apiKeys,
    oauthClients: validated.oauthClients.map((client) => {
      if (isApprovalPasswordHash(client.approvalPassword)) {
        return client;
      }
      migratedCount += 1;
      return {
        ...client,
        approvalPassword: hashApprovalPassword(client.approvalPassword),
      };
    }),
  };

  if (migratedCount > 0) {
    try {
      writeJsonFileAtomically(filePath, normalized);
      console.log(
        `[Auth] Hashed ${migratedCount} plaintext OAuth approvalPassword(s) in "${filePath}".`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `[Auth] Hashed ${migratedCount} plaintext OAuth approvalPassword(s) in memory, but could not persist to "${filePath}" (${msg}).`,
      );
    }
  }

  return normalized;
}

/**
 * Loads and validates data/accounts.json synchronously on startup.
 * Automatically hashes any plaintext OAuth approvalPassword values using scrypt.
 * Throws immediately if the file is missing, invalid JSON, or fails validation.
 */
export function loadAccountStore(filePath = getDefaultAccountsFilePath()): AccountStore {
  const validated = readAndMigrateAccountsFile(filePath);
  return new AccountStore(filePath, validated);
}
