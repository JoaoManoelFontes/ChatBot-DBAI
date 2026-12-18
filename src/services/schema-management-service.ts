import type { FastifyBaseLogger } from 'fastify'
import { pg } from '../db/pg/pg-client'
import {
  publishSchemaRegistry,
  readSchemaRegistry,
  requireSchemaRegistry,
} from '../db/redis/schema-registry'
import { getDatabaseSchemaWithRelations } from '../utils/get-json-db-schema'
import {
  type Metadata,
  type SchemaRegistry,
  composeSchema,
  normalizeMetadata,
  normalizeSchema,
  physicalChecksum,
  reconcileMetadata,
} from '../utils/normalize-schema'

export class SchemaManagementError extends Error {
  constructor(public readonly statusCode: 409 | 422 | 503) {
    super(
      statusCode === 409
        ? 'schema_conflict'
        : statusCode === 422
          ? 'invalid_schema_reference'
          : 'infrastructure_failed'
    )
  }
}

function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}

export async function replaceSchemaMetadata(
  expectedRevision: number,
  input: Metadata
) {
  const previous = await requireSchemaRegistry()
  if (previous.revision !== expectedRevision)
    throw new SchemaManagementError(409)
  const metadata = normalizeMetadata(input)
  const reconciled = reconcileMetadata(previous.physicalSchema, metadata)
  if (
    reconciled.invalidMetadata.length ||
    metadata.tables.some(
      configured =>
        !previous.physicalSchema.schema.some(
          table =>
            table.schemaName === configured.schemaName &&
            table.name === configured.name
        )
    )
  ) {
    throw new SchemaManagementError(422)
  }
  if (same(metadata, previous.metadata) && !previous.invalidMetadata.length)
    return previous
  const effectiveSchema = composeSchema(previous.physicalSchema, metadata)
  const candidate = {
    ...previous,
    metadata,
    invalidMetadata: [],
    effectiveSchema,
    version:
      previous.version +
      Number(!same(effectiveSchema, previous.effectiveSchema)),
    revision: previous.revision + 1,
    updatedAt: new Date().toISOString(),
  }
  if (!(await publishSchemaRegistry(previous, candidate)))
    throw new SchemaManagementError(409)
  return candidate
}

export async function synchronizeSchema(
  trigger: 'startup' | 'manual' | 'periodic',
  logger: Pick<FastifyBaseLogger, 'info' | 'error'>
) {
  const started = Date.now()
  let stage = 'registry_read'
  logger.info({ trigger, stage }, 'Schema synchronization started')
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      stage = 'registry_read'
      const previous = await readSchemaRegistry()
      stage = 'capture'
      const physicalSchema = normalizeSchema(
        await pg.begin('isolation level repeatable read read only', sql =>
          getDatabaseSchemaWithRelations(sql)
        )
      )
      stage = 'composition'
      const reconciled = reconcileMetadata(
        physicalSchema,
        previous?.metadata ?? { tables: [] }
      )
      const metadata = reconciled.metadata
      const invalidMetadata = [
        ...(previous?.invalidMetadata ?? []),
        ...reconciled.invalidMetadata,
      ]
      const effectiveSchema = composeSchema(physicalSchema, metadata)
      const now = new Date().toISOString()
      const changed =
        !previous ||
        !same(physicalSchema, previous.physicalSchema) ||
        !same(metadata, previous.metadata) ||
        !same(invalidMetadata, previous.invalidMetadata)
      const candidate: SchemaRegistry = changed
        ? {
            physicalSchema,
            metadata,
            invalidMetadata,
            effectiveSchema,
            physicalChecksum: physicalChecksum(physicalSchema),
            version: previous
              ? previous.version +
                Number(!same(effectiveSchema, previous.effectiveSchema))
              : 1,
            revision: (previous?.revision ?? 0) + 1,
            createdAt: previous?.createdAt ?? now,
            lastSyncedAt: now,
            updatedAt: now,
          }
        : previous
      stage = 'publication'
      if (changed && !(await publishSchemaRegistry(previous, candidate)))
        continue
      logger.info(
        {
          trigger,
          stage,
          result: changed ? 'updated' : 'unchanged',
          durationMs: Date.now() - started,
          oldVersion: previous?.version,
          version: candidate.version,
          revision: candidate.revision,
          invalidations: reconciled.invalidMetadata.length,
        },
        'Schema synchronization completed'
      )
      return { changed, registry: candidate }
    }
    throw new SchemaManagementError(409)
  } catch (error) {
    logger.error(
      {
        trigger,
        stage,
        durationMs: Date.now() - started,
        result:
          error instanceof SchemaManagementError && error.statusCode === 409
            ? 'conflict'
            : 'failed',
        category: 'schema_sync_failed',
      },
      'Schema synchronization failed'
    )
    throw error instanceof SchemaManagementError
      ? error
      : new SchemaManagementError(503)
  }
}

export async function startSchemaSynchronization(
  intervalSeconds: number,
  logger: Pick<FastifyBaseLogger, 'info' | 'error'>
) {
  await synchronizeSchema('startup', logger).catch(() => undefined)
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule(remaining = intervalSeconds * 1000) {
    if (stopped || intervalSeconds === 0) return
    const delay = Math.min(remaining, 2147483647)
    timer = setTimeout(async () => {
      if (remaining > delay) return schedule(remaining - delay)
      await synchronizeSchema('periodic', logger).catch(() => undefined)
      schedule()
    }, delay)
    timer.unref()
  }
  schedule()
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
