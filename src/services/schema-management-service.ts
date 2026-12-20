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
  metadataWriteSchema,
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
  const metadata = normalizeMetadata(metadataWriteSchema.parse(input))
  const reconciled = reconcileMetadata(previous.physicalSchema, metadata)
  const disabled = [
    ...previous.invalidMetadata.filter(
      item => item.field === 'enabled' && item.value === false
    ),
    ...previous.metadata.tables.flatMap(table => [
      ...(table.enabled === false ? [{ ...table, column: undefined }] : []),
      ...table.columns
        .filter(c => c.enabled === false)
        .map(c => ({ ...table, column: c.name })),
    ]),
  ]
  for (const item of disabled) {
    const table = metadata.tables.find(
      t => t.schemaName === item.schemaName && t.name === item.name
    )
    if (
      !table ||
      (item.column !== undefined &&
        !table.columns.some(c => c.name === item.column))
    )
      throw new SchemaManagementError(422)
    if ('field' in item && item.column === undefined && table.enabled !== false)
      throw new SchemaManagementError(422)
  }
  const knownPending = (item: (typeof reconciled.invalidMetadata)[number]) =>
    item.field === 'enabled' &&
    item.value === false &&
    previous.invalidMetadata.some(
      p =>
        p.schemaName === item.schemaName &&
        p.name === item.name &&
        p.column === item.column &&
        p.field === 'enabled' &&
        p.value === false
    )
  for (const configured of metadata.tables) {
    const table = previous.physicalSchema.schema.find(
      t => t.schemaName === configured.schemaName && t.name === configured.name
    )
    for (const column of configured.columns) {
      if (
        !table?.columns.some(c => c.name === column.name) &&
        !(
          column.enabled === false &&
          knownPending({
            schemaName: configured.schemaName,
            name: configured.name,
            column: column.name,
            field: 'enabled',
            value: false,
            reason: table ? 'column_removed' : 'table_removed',
          })
        )
      )
        throw new SchemaManagementError(422)
    }
  }
  if (
    reconciled.invalidMetadata.some(item => !knownPending(item)) ||
    metadata.tables.some(
      configured =>
        !previous.physicalSchema.schema.some(
          table =>
            table.schemaName === configured.schemaName &&
            table.name === configured.name
        ) &&
        !(
          configured.enabled === false &&
          previous.invalidMetadata.some(
            p =>
              p.schemaName === configured.schemaName &&
              p.name === configured.name &&
              p.column === undefined &&
              p.field === 'enabled' &&
              p.value === false
          )
        ) &&
        !(
          configured.enabled === true &&
          configured.columns.length > 0 &&
          configured.description === undefined &&
          configured.time_column === undefined &&
          configured.columns.every(c => c.enabled === false)
        )
    )
  ) {
    throw new SchemaManagementError(422)
  }
  const active = reconciled.metadata
  const pending = reconciled.invalidMetadata
  if (
    same(active, previous.metadata) &&
    same(pending, previous.invalidMetadata)
  )
    return previous
  const effectiveSchema = composeSchema(
    previous.physicalSchema,
    active,
    pending
  )
  const candidate = {
    ...previous,
    metadata: active,
    invalidMetadata: pending,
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
        previous?.metadata ?? { tables: [] },
        previous?.invalidMetadata
      )
      const metadata = reconciled.metadata
      const invalidMetadata = reconciled.invalidMetadata
      const effectiveSchema = composeSchema(
        physicalSchema,
        metadata,
        invalidMetadata
      )
      const now = new Date().toISOString()
      const changed =
        !previous ||
        !same(physicalSchema, previous.physicalSchema) ||
        !same(metadata, previous.metadata) ||
        !same(effectiveSchema, previous.effectiveSchema) ||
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
