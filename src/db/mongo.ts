import {
  MongoClient,
  ObjectId,
  Decimal128,
  Long,
  Binary,
  Timestamp,
  type Db,
  type Document,
  type Filter,
  type Sort,
  type IndexDescriptionInfo,
} from 'mongodb';
import type { MongoConfig } from './index.js';
import { executeWithQueryLog } from './logger.js';

export const MAX_MONGO_DOCS = 100;
export const MAX_DISTINCT_VALUES = 100;
export const MAX_QUERY_TIME_MS = 15_000;

export interface CollectionInfo {
  name: string;
  type: string;
}

export interface InferredFieldSchema {
  field: string;
  types: string[];
  presentIn: number;
  presencePercent: number;
}

export interface CollectionDescription {
  collection: string;
  estimatedDocumentCount: number;
  sampledDocuments: number;
  fields: InferredFieldSchema[];
  indexes: Record<string, unknown>[];
}

export interface FindDocumentsInput {
  collection: string;
  filter?: Record<string, unknown>;
  projection?: Record<string, unknown>;
  sort?: Record<string, 1 | -1>;
  limit?: number;
  skip?: number;
}

export interface FindDocumentsResult {
  collection: string;
  count: number;
  maxDocsLimit: number;
  truncated: boolean;
  documents: unknown[];
}

export interface AggregateInput {
  collection: string;
  pipeline: Record<string, unknown>[];
}

export interface AggregateResult {
  collection: string;
  count: number;
  maxDocsLimit: number;
  truncated: boolean;
  documents: unknown[];
}

export interface CountDocumentsInput {
  collection: string;
  filter?: Record<string, unknown>;
}

export interface CountDocumentsResult {
  collection: string;
  count: number;
}

export interface DistinctInput {
  collection: string;
  field: string;
  filter?: Record<string, unknown>;
}

export interface DistinctResult {
  collection: string;
  field: string;
  totalDistinctCount: number;
  maxValuesLimit: number;
  truncated: boolean;
  values: unknown[];
}

export class MongoValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MongoValidationError';
  }
}

const FORBIDDEN_QUERY_OPERATORS = new Set(['$where', '$function', '$accumulator']);
const FORBIDDEN_PIPELINE_STAGES = new Set(['$out', '$merge']);

export function isCollectionAllowed(
  collection: string,
  allowedCollections: Set<string>,
): boolean {
  if (allowedCollections.size === 0) {
    return true;
  }
  return allowedCollections.has(collection.trim().toLowerCase());
}

function assertNoForbiddenOperators(node: unknown, checkPipelineStages: boolean): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      assertNoForbiddenOperators(item, checkPipelineStages);
    }
    return;
  }

  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase();
      if (FORBIDDEN_QUERY_OPERATORS.has(normalizedKey)) {
        throw new MongoValidationError(
          `Forbidden MongoDB operator detected: "${key}". Server-side JavaScript execution is disabled.`,
        );
      }
      if (checkPipelineStages && FORBIDDEN_PIPELINE_STAGES.has(normalizedKey)) {
        throw new MongoValidationError(
          `Forbidden MongoDB aggregation stage detected: "${key}". Only read-only pipelines are permitted.`,
        );
      }
      assertNoForbiddenOperators(value, checkPipelineStages);
    }
  }
}

export function validateReadOnlyFilter(filter: Record<string, unknown> | undefined): Filter<Document> {
  if (!filter) {
    return {};
  }
  assertNoForbiddenOperators(filter, false);
  return filter as Filter<Document>;
}

export function validateReadOnlyPipeline(pipeline: Record<string, unknown>[]): Document[] {
  if (!Array.isArray(pipeline) || pipeline.length === 0) {
    throw new MongoValidationError('Aggregation pipeline must be a non-empty array of stages.');
  }
  for (const stage of pipeline) {
    if (stage === null || typeof stage !== 'object' || Array.isArray(stage)) {
      throw new MongoValidationError('Each aggregation pipeline stage must be a JSON object.');
    }
    assertNoForbiddenOperators(stage, true);
  }
  return pipeline as Document[];
}

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (value instanceof ObjectId) return 'ObjectId';
  if (value instanceof Date) return 'Date';
  if (value instanceof Decimal128) return 'Decimal128';
  if (value instanceof Long) return 'Long';
  if (value instanceof Binary) return 'Binary';
  if (value instanceof Timestamp) return 'Timestamp';
  if (value instanceof RegExp) return 'RegExp';
  if (Array.isArray(value)) return 'Array';
  return typeof value;
}

function serializeBsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof ObjectId) return value.toHexString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Decimal128) return value.toString();
  if (value instanceof Long) return value.toString();
  if (value instanceof Timestamp) return value.toString();
  if (value instanceof Binary) return value.toString('base64');
  if (value instanceof RegExp) return value.toString();
  if (Array.isArray(value)) return value.map((item) => serializeBsonValue(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = serializeBsonValue(v);
    }
    return out;
  }
  return value;
}

function collectFieldStats(
  doc: Record<string, unknown>,
  stats: Map<string, { types: Set<string>; count: number }>,
  prefix = '',
  depth = 0,
): void {
  if (depth > 4) {
    return;
  }
  for (const [key, value] of Object.entries(doc)) {
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    const valueType = describeValueType(value);
    let entry = stats.get(fieldPath);
    if (!entry) {
      entry = { types: new Set<string>(), count: 0 };
      stats.set(fieldPath, entry);
    }
    entry.types.add(valueType);
    entry.count += 1;

    if (
      valueType === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value as Record<string, unknown>).length > 0
    ) {
      collectFieldStats(value as Record<string, unknown>, stats, fieldPath, depth + 1);
    }
  }
}

function formatMongoTarget(uri: string, explicitDb?: string): string {
  try {
    const parsed = new URL(uri);
    const dbFromUri = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
    const dbName = explicitDb || dbFromUri || '(default)';
    const hostPart = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    return `${hostPart}/${dbName}`;
  } catch {
    return explicitDb ? `(uri)/${explicitDb}` : '(uri)';
  }
}

export class MongoDbClient {
  readonly databaseId: string;
  private readonly client: MongoClient;
  private readonly databaseName?: string;
  private readonly allowedCollections: Set<string>;
  private readonly targetDescription: string;
  private connectPromise: Promise<MongoClient> | null = null;
  private isConnected = false;

  constructor(mongoConfig: MongoConfig) {
    this.databaseId = mongoConfig.databaseId ?? 'mongo-default';
    this.databaseName = mongoConfig.database;
    this.allowedCollections = mongoConfig.allowedCollections;
    this.targetDescription = formatMongoTarget(mongoConfig.uri, mongoConfig.database);

    // Single reusable MongoClient with conservative pool settings for interactive MCP read workloads.
    this.client = new MongoClient(mongoConfig.uri, {
      maxPoolSize: 10, // Matches SQL pool cap; sufficient for concurrent MCP tool calls
      minPoolSize: 0, // Avoids holding idle server connections (~1 MB each) when inactive
      maxIdleTimeMS: 30_000, // Prunes idle sockets cleanly
      serverSelectionTimeoutMS: 5_000, // Fail fast when MongoDB is unreachable
      socketTimeoutMS: 30_000, // Prevents hung read operations
    });

    this.client.on('topologyClosed', () => {
      this.isConnected = false;
    });
  }

  get connected(): boolean {
    return this.isConnected;
  }

  get target(): string {
    return this.targetDescription;
  }

  async connect(): Promise<MongoClient> {
    if (this.isConnected) {
      return this.client;
    }
    if (!this.connectPromise) {
      this.connectPromise = this.client
        .connect()
        .then((connectedClient) => {
          this.isConnected = true;
          return connectedClient;
        })
        .finally(() => {
          this.connectPromise = null;
        });
    }
    return this.connectPromise;
  }

  async getDb(): Promise<Db> {
    const connectedClient = await this.connect();
    return this.databaseName ? connectedClient.db(this.databaseName) : connectedClient.db();
  }

  async close(): Promise<void> {
    if (this.isConnected || this.connectPromise) {
      await this.client.close();
      this.isConnected = false;
    }
  }

  isCollectionAllowed(collection: string): boolean {
    return isCollectionAllowed(collection, this.allowedCollections);
  }

  private assertCollectionAllowed(collection: string): void {
    if (!this.isCollectionAllowed(collection)) {
      throw new MongoValidationError(
        `Access denied: collection "${collection}" is not in MONGO_ALLOWED_COLLECTIONS.`,
      );
    }
  }

  async listCollections(): Promise<CollectionInfo[]> {
    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'listCollections',
        getResultCount: (rows) => rows.length,
      },
      async () => {
        const db = await this.getDb();
        const collections = await db.listCollections({}, { nameOnly: false }).toArray();
        return collections
          .map((item) => ({
            name: item.name,
            type: item.type ?? 'collection',
          }))
          .filter((item) => this.isCollectionAllowed(item.name))
          .sort((a, b) => a.name.localeCompare(b.name));
      },
    );
  }

  async listIndexes(collection: string): Promise<Record<string, unknown>[]> {
    this.assertCollectionAllowed(collection);
    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'listIndexes',
        collection,
        getResultCount: (rows) => rows.length,
      },
      async () => {
        const db = await this.getDb();
        const indexes: IndexDescriptionInfo[] = await db.collection(collection).listIndexes().toArray();
        return indexes.map((idx) => serializeBsonValue(idx) as Record<string, unknown>);
      },
    );
  }

  async describeCollection(collection: string, sampleSize = 20): Promise<CollectionDescription> {
    this.assertCollectionAllowed(collection);
    const cappedSample = Math.max(1, Math.min(sampleSize, MAX_MONGO_DOCS));

    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'describeCollection',
        collection,
        params: { sampleSize: cappedSample },
        getResultCount: (res) => res.sampledDocuments,
      },
      async () => {
        const db = await this.getDb();
        const col = db.collection(collection);

        const [estimatedDocumentCount, sampleDocs, indexes] = await Promise.all([
          col.estimatedDocumentCount({ maxTimeMS: MAX_QUERY_TIME_MS }),
          col.find({}, { limit: cappedSample, maxTimeMS: MAX_QUERY_TIME_MS }).toArray(),
          col.listIndexes().toArray(),
        ]);

        const fieldStats = new Map<string, { types: Set<string>; count: number }>();
        for (const doc of sampleDocs) {
          collectFieldStats(doc as Record<string, unknown>, fieldStats);
        }

        const sampledCount = sampleDocs.length;
        const fields: InferredFieldSchema[] = Array.from(fieldStats.entries())
          .map(([field, info]) => ({
            field,
            types: Array.from(info.types).sort(),
            presentIn: info.count,
            presencePercent: sampledCount > 0 ? Math.round((info.count / sampledCount) * 100) : 0,
          }))
          .sort((a, b) => a.field.localeCompare(b.field));

        return {
          collection,
          estimatedDocumentCount,
          sampledDocuments: sampledCount,
          fields,
          indexes: indexes.map((idx) => serializeBsonValue(idx) as Record<string, unknown>),
        };
      },
    );
  }

  async findDocuments(input: FindDocumentsInput): Promise<FindDocumentsResult> {
    this.assertCollectionAllowed(input.collection);
    const filter = validateReadOnlyFilter(input.filter);
    const limit = Math.max(1, Math.min(input.limit ?? 20, MAX_MONGO_DOCS));
    const skip = Math.max(0, input.skip ?? 0);

    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'find',
        collection: input.collection,
        params: {
          filter,
          ...(input.projection !== undefined ? { projection: input.projection } : {}),
          ...(input.sort !== undefined ? { sort: input.sort } : {}),
          skip,
          limit,
        },
        getResultCount: (res) => res.count,
      },
      async () => {
        const db = await this.getDb();
        const cursor = db.collection(input.collection).find(filter, {
          projection: input.projection,
          sort: input.sort as Sort | undefined,
          skip,
          limit: limit + 1,
          maxTimeMS: MAX_QUERY_TIME_MS,
        });

        const rawDocs = await cursor.toArray();
        const truncated = rawDocs.length > limit;
        const docs = (truncated ? rawDocs.slice(0, limit) : rawDocs).map((doc) =>
          serializeBsonValue(doc),
        );

        return {
          collection: input.collection,
          count: docs.length,
          maxDocsLimit: limit,
          truncated,
          documents: docs,
        };
      },
    );
  }

  async aggregate(input: AggregateInput): Promise<AggregateResult> {
    this.assertCollectionAllowed(input.collection);
    const validatedPipeline = validateReadOnlyPipeline(input.pipeline);
    const safePipeline: Document[] = [...validatedPipeline, { $limit: MAX_MONGO_DOCS + 1 }];

    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'aggregate',
        collection: input.collection,
        params: { pipeline: safePipeline },
        getResultCount: (res) => res.count,
      },
      async () => {
        const db = await this.getDb();
        const rawDocs = await db
          .collection(input.collection)
          .aggregate(safePipeline, { maxTimeMS: MAX_QUERY_TIME_MS })
          .toArray();

        const truncated = rawDocs.length > MAX_MONGO_DOCS;
        const docs = (truncated ? rawDocs.slice(0, MAX_MONGO_DOCS) : rawDocs).map((doc) =>
          serializeBsonValue(doc),
        );

        return {
          collection: input.collection,
          count: docs.length,
          maxDocsLimit: MAX_MONGO_DOCS,
          truncated,
          documents: docs,
        };
      },
    );
  }

  async countDocuments(input: CountDocumentsInput): Promise<CountDocumentsResult> {
    this.assertCollectionAllowed(input.collection);
    const filter = validateReadOnlyFilter(input.filter);

    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'countDocuments',
        collection: input.collection,
        params: { filter },
        getResultCount: (res) => res.count,
      },
      async () => {
        const db = await this.getDb();
        const count = await db
          .collection(input.collection)
          .countDocuments(filter, { maxTimeMS: MAX_QUERY_TIME_MS });

        return {
          collection: input.collection,
          count,
        };
      },
    );
  }

  async distinct(input: DistinctInput): Promise<DistinctResult> {
    this.assertCollectionAllowed(input.collection);
    const field = input.field.trim();
    if (!field) {
      throw new MongoValidationError('Field name for distinct() cannot be empty.');
    }

    const filter = validateReadOnlyFilter(input.filter);

    return executeWithQueryLog(
      {
        provider: 'mongo',
        databaseId: this.databaseId,
        target: this.targetDescription,
        operation: 'distinct',
        collection: input.collection,
        params: { field, filter },
        getResultCount: (res) => res.values.length,
      },
      async () => {
        const db = await this.getDb();
        const rawValues = await db
          .collection(input.collection)
          .distinct(field, filter, { maxTimeMS: MAX_QUERY_TIME_MS });

        const truncated = rawValues.length > MAX_DISTINCT_VALUES;
        const values = (truncated ? rawValues.slice(0, MAX_DISTINCT_VALUES) : rawValues).map((v) =>
          serializeBsonValue(v),
        );

        return {
          collection: input.collection,
          field,
          totalDistinctCount: rawValues.length,
          maxValuesLimit: MAX_DISTINCT_VALUES,
          truncated,
          values,
        };
      },
    );
  }
}
