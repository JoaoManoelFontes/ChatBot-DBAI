import { createHash } from 'node:crypto'
import { z } from 'zod'

const columnSchema = z
  .object({
    name: z.string(),
    type: z.string(),
    dataType: z.string(),
    description: z.string().nullable(),
    null: z.boolean(),
    default: z.string().nullable(),
    primary: z.boolean(),
    unique: z.boolean(),
  })
  .strict()

const tableSchema = z
  .object({
    name: z.string(),
    schemaName: z.string(),
    description: z.string().nullable(),
    columns: z.array(columnSchema),
  })
  .strict()

const relationSchema = z
  .object({
    fromTable: z.string(),
    fromSchema: z.string(),
    fromColumn: z.string(),
    toTable: z.string(),
    toSchema: z.string(),
    toColumn: z.string(),
    constraintName: z.string(),
  })
  .strict()

function tableId(table: { schemaName: string; name: string }) {
  return JSON.stringify([table.schemaName, table.name])
}

function unique<T>(values: T[], key: (value: T) => string) {
  return new Set(values.map(key)).size === values.length
}

export const physicalSchema = z
  .object({
    schema: z.array(tableSchema),
    relations: z.array(relationSchema),
  })
  .strict()
  .refine(value => {
    if (!unique(value.schema, tableId)) return false
    if (!unique(value.relations, relation => JSON.stringify(relation)))
      return false
    if (!value.schema.every(table => unique(table.columns, c => c.name)))
      return false
    return value.relations.every(relation => {
      const source = value.schema.find(
        table =>
          table.schemaName === relation.fromSchema &&
          table.name === relation.fromTable
      )
      const target = value.schema.find(
        table =>
          table.schemaName === relation.toSchema &&
          table.name === relation.toTable
      )
      return (
        source?.columns.some(c => c.name === relation.fromColumn) &&
        (target
          ? target.columns.some(c => c.name === relation.toColumn)
          : relation.toSchema !== 'public')
      )
    })
  }, 'Invalid physical identities or relationships')

export const metadataSchema = z
  .object({
    tables: z.array(
      z
        .object({
          schemaName: z.string(),
          name: z.string(),
          description: z.string().optional(),
          time_column: z.string().optional(),
          columns: z.array(
            z
              .object({
                name: z.string(),
                description: z.string(),
              })
              .strict()
          ),
        })
        .strict()
    ),
  })
  .strict()
  .refine(
    value =>
      unique(value.tables, tableId) &&
      value.tables.every(table => unique(table.columns, c => c.name)),
    'Duplicate metadata identities'
  )

const invalidMetadataSchema = z
  .object({
    schemaName: z.string(),
    name: z.string(),
    column: z.string().optional(),
    field: z.enum(['description', 'time_column']),
    value: z.string(),
    reason: z.enum([
      'table_removed',
      'column_removed',
      'invalid_temporal_type',
    ]),
  })
  .strict()

const effectiveSchema = z
  .object({
    schema: z.array(tableSchema.extend({ time_column: z.string().optional() })),
    relations: z.array(relationSchema),
  })
  .strict()

export type PhysicalSchema = z.infer<typeof physicalSchema>
export type Metadata = z.infer<typeof metadataSchema>
export type InvalidMetadata = z.infer<typeof invalidMetadataSchema>

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareTables(
  a: { schemaName: string; name: string },
  b: { schemaName: string; name: string }
) {
  return compare(a.schemaName, b.schemaName) || compare(a.name, b.name)
}

export function normalizeSchema(input: PhysicalSchema): PhysicalSchema {
  const value = physicalSchema.parse(input)
  return {
    schema: value.schema
      .map(table => ({
        ...table,
        columns: table.columns.sort((a, b) => compare(a.name, b.name)),
      }))
      .sort(compareTables),
    relations: value.relations.sort((a, b) => {
      const left = Object.values(a)
      const right = Object.values(b)
      for (let index = 0; index < left.length; index++) {
        const order = compare(left[index], right[index])
        if (order) return order
      }
      return 0
    }),
  }
}

export function physicalChecksum(input: PhysicalSchema) {
  const value = normalizeSchema(input)
  const projection = {
    schema: value.schema.map(({ description, columns, ...table }) => ({
      ...table,
      columns: columns.map(({ description, ...column }) => column),
    })),
    relations: value.relations,
  }
  return createHash('sha256').update(JSON.stringify(projection)).digest('hex')
}

export function normalizeMetadata(input: Metadata): Metadata {
  const value = metadataSchema.parse(input)
  return {
    tables: value.tables
      .map(table => ({
        ...table,
        columns: table.columns.sort((a, b) => compare(a.name, b.name)),
      }))
      .sort(compareTables),
  }
}

export function reconcileMetadata(
  physical: PhysicalSchema,
  metadata: Metadata
) {
  const invalidMetadata: InvalidMetadata[] = []
  const tables: Metadata['tables'] = []
  for (const configured of normalizeMetadata(metadata).tables) {
    const table = physical.schema.find(t => tableId(t) === tableId(configured))
    const valid: Metadata['tables'][number] = {
      schemaName: configured.schemaName,
      name: configured.name,
      columns: [],
    }
    const invalidate = (
      field: InvalidMetadata['field'],
      value: string,
      reason: InvalidMetadata['reason'],
      column?: string
    ) => {
      invalidMetadata.push({
        schemaName: configured.schemaName,
        name: configured.name,
        field,
        value,
        reason,
        ...(column === undefined ? {} : { column }),
      })
    }
    if (configured.description !== undefined) {
      if (table) valid.description = configured.description
      else invalidate('description', configured.description, 'table_removed')
    }
    if (configured.time_column !== undefined) {
      const column = table?.columns.find(c => c.name === configured.time_column)
      if (
        column &&
        [
          'date',
          'timestamp without time zone',
          'timestamp with time zone',
        ].includes(column.type)
      ) {
        valid.time_column = configured.time_column
      } else {
        invalidate(
          'time_column',
          configured.time_column,
          !table
            ? 'table_removed'
            : !column
              ? 'column_removed'
              : 'invalid_temporal_type'
        )
      }
    }
    for (const column of configured.columns) {
      if (table?.columns.some(c => c.name === column.name))
        valid.columns.push(column)
      else
        invalidate(
          'description',
          column.description,
          table ? 'column_removed' : 'table_removed',
          column.name
        )
    }
    if (table) tables.push(valid)
  }
  return { metadata: normalizeMetadata({ tables }), invalidMetadata }
}

export function composeSchema(physical: PhysicalSchema, metadata: Metadata) {
  return {
    schema: physical.schema.map(table => {
      const configured = metadata.tables.find(
        t => tableId(t) === tableId(table)
      )
      return {
        ...table,
        description: configured?.description ?? table.description,
        columns: table.columns.map(column => ({
          ...column,
          description:
            configured?.columns.find(c => c.name === column.name)
              ?.description ?? column.description,
        })),
        ...(configured?.time_column === undefined
          ? {}
          : { time_column: configured.time_column }),
      }
    }),
    relations: physical.relations,
  }
}

export const registrySchema = z
  .object({
    physicalSchema,
    metadata: metadataSchema,
    invalidMetadata: z.array(invalidMetadataSchema),
    effectiveSchema,
    physicalChecksum: z.string().regex(/^[a-f0-9]{64}$/),
    version: z.number().int().positive().safe(),
    revision: z.number().int().positive().safe(),
    createdAt: z.string().datetime(),
    lastSyncedAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict()
  .refine(value => {
    const reconciled = reconcileMetadata(value.physicalSchema, value.metadata)
    return (
      reconciled.invalidMetadata.length === 0 &&
      value.metadata.tables.every(configured =>
        value.physicalSchema.schema.some(
          table => tableId(table) === tableId(configured)
        )
      ) &&
      JSON.stringify(composeSchema(value.physicalSchema, value.metadata)) ===
        JSON.stringify(value.effectiveSchema)
    )
  }, 'Inconsistent registry context')

export type SchemaRegistry = z.infer<typeof registrySchema>
export type SchemaIdentity = Pick<SchemaRegistry, 'createdAt' | 'version'>
