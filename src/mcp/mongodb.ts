import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  MAX_MONGO_DOCS,
  MongoValidationError,
  type MongoDbClient,
} from '../db/mongo.js';
import { readThroughCache, type RedisCoordinator } from '../lib/redis.js';
import {
  databaseIdInputSchema,
  logMcpToolCall,
  resolveProviderClient,
} from './context.js';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

const collectionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe('MongoDB collection name.');

const jsonObjectSchema = z.record(z.string(), z.unknown());

function formatMongoError(
  action: string,
  error: unknown,
): { isError: true; content: [{ type: 'text'; text: string }] } {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = error instanceof MongoValidationError ? 'Query rejected' : `Failed to ${action}`;
  return {
    isError: true,
    content: [{ type: 'text', text: `${prefix}: ${message}` }],
  };
}

export function registerMongodbTools(
  server: McpServer,
  mongoClients: Map<string, MongoDbClient>,
  redis?: RedisCoordinator,
): void {
  // Tool 1: mongo_list_collections
  server.registerTool(
    'mongo_list_collections',
    {
      title: 'List MongoDB Collections',
      description: 'List available collections and views in the configured MongoDB database.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'list_collections', { databaseId: resolved.databaseId });
      try {
        const collections = await readThroughCache(
          redis,
          resolved.databaseId,
          'list_collections',
          () => resolved.client.listCollections(),
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  databaseId: resolved.databaseId,
                  count: collections.length,
                  collections,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('list MongoDB collections', error);
      }
    },
  );

  // Tool 2: mongo_describe_collection
  server.registerTool(
    'mongo_describe_collection',
    {
      title: 'Describe MongoDB Collection Schema',
      description:
        'Infer field names, data types, and presence frequency by sampling documents from a MongoDB collection, along with estimated document count and indexes.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
        sampleSize: z
          .number()
          .int()
          .min(1)
          .max(MAX_MONGO_DOCS)
          .default(20)
          .describe('Number of documents to sample for schema inference (1-100, default 20).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection, sampleSize }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'describe_collection', {
        databaseId: resolved.databaseId,
        collection,
        sampleSize,
      });
      try {
        const description = await readThroughCache(
          redis,
          resolved.databaseId,
          `describe_collection:${collection}:${sampleSize}`,
          () => resolved.client.describeCollection(collection, sampleSize),
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...description }, null, 2),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('describe MongoDB collection', error);
      }
    },
  );

  // Tool 3: mongo_find
  server.registerTool(
    'mongo_find',
    {
      title: 'Find MongoDB Documents',
      description:
        'Execute a read-only find() query on a MongoDB collection with optional filter, projection, sort, skip, and limit (capped at 100 documents). Server-side JS operators ($where, $function, $accumulator) are blocked.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
        filter: jsonObjectSchema
          .optional()
          .describe('Optional MongoDB query filter object (e.g. {"status": "active"}).'),
        projection: jsonObjectSchema
          .optional()
          .describe('Optional projection object (e.g. {"name": 1, "email": 1}).'),
        sort: z
          .record(z.string(), z.union([z.literal(1), z.literal(-1)]))
          .optional()
          .describe('Optional sort specification (e.g. {"createdAt": -1}).'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_MONGO_DOCS)
          .default(20)
          .describe('Maximum documents to return (1-100, default 20).'),
        skip: z
          .number()
          .int()
          .min(0)
          .default(0)
          .describe('Number of matching documents to skip (default 0).'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection, filter, projection, sort, limit, skip }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'find', {
        databaseId: resolved.databaseId,
        collection,
        filter,
        projection,
        sort,
        limit,
        skip,
      });
      try {
        const result = await resolved.client.findDocuments({
          collection,
          filter,
          projection,
          sort,
          limit,
          skip,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...result }, null, 2),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('execute MongoDB find query', error);
      }
    },
  );

  // Tool 4: mongo_aggregate
  server.registerTool(
    'mongo_aggregate',
    {
      title: 'Run Read-Only MongoDB Aggregation Pipeline',
      description:
        'Execute a read-only MongoDB aggregation pipeline. Write stages ($out, $merge) and JS operators ($where, $function, $accumulator) are blocked. Results are automatically capped at 100 documents.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
        pipeline: z
          .array(jsonObjectSchema)
          .min(1)
          .max(50)
          .describe(
            'Array of MongoDB aggregation pipeline stages (e.g. [{"$match": {...}}, {"$group": {...}}]).',
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection, pipeline }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'aggregate', {
        databaseId: resolved.databaseId,
        collection,
        pipeline,
      });
      try {
        const result = await resolved.client.aggregate({ collection, pipeline });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...result }, null, 2),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('execute MongoDB aggregation', error);
      }
    },
  );

  // Tool 5: mongo_count_documents
  server.registerTool(
    'mongo_count_documents',
    {
      title: 'Count MongoDB Documents',
      description: 'Count documents in a MongoDB collection matching an optional filter.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
        filter: jsonObjectSchema
          .optional()
          .describe('Optional MongoDB query filter object.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection, filter }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'count_documents', {
        databaseId: resolved.databaseId,
        collection,
        filter,
      });
      try {
        const result = await resolved.client.countDocuments({ collection, filter });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...result }, null, 2),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('count MongoDB documents', error);
      }
    },
  );

  // Tool 6: mongo_distinct
  server.registerTool(
    'mongo_distinct',
    {
      title: 'Get Distinct MongoDB Field Values',
      description:
        'Return distinct values for a specified field in a MongoDB collection with an optional filter (capped at 100 values).',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
        field: z
          .string()
          .trim()
          .min(1)
          .max(255)
          .describe('Field name or dot-notation path to retrieve distinct values for.'),
        filter: jsonObjectSchema
          .optional()
          .describe('Optional MongoDB query filter object.'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection, field, filter }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'distinct', {
        databaseId: resolved.databaseId,
        collection,
        field,
        filter,
      });
      try {
        const result = await resolved.client.distinct({ collection, field, filter });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ databaseId: resolved.databaseId, ...result }, null, 2),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('query distinct MongoDB values', error);
      }
    },
  );

  // Tool 7: mongo_list_indexes
  server.registerTool(
    'mongo_list_indexes',
    {
      title: 'List MongoDB Collection Indexes',
      description: 'List all indexes (key spec, unique, sparse, TTL, etc.) on a MongoDB collection.',
      inputSchema: {
        databaseId: databaseIdInputSchema,
        collection: collectionNameSchema,
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    async ({ databaseId, collection }) => {
      const resolved = resolveProviderClient('mongo', mongoClients, databaseId);
      if ('error' in resolved) {
        return { isError: true, content: [{ type: 'text', text: resolved.error }] };
      }

      logMcpToolCall('mongodb', 'list_indexes', {
        databaseId: resolved.databaseId,
        collection,
      });
      try {
        const indexes = await readThroughCache(
          redis,
          resolved.databaseId,
          `list_indexes:${collection}`,
          () => resolved.client.listIndexes(collection),
        );
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  databaseId: resolved.databaseId,
                  collection,
                  count: indexes.length,
                  indexes,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (error) {
        return formatMongoError('list MongoDB indexes', error);
      }
    },
  );
}
