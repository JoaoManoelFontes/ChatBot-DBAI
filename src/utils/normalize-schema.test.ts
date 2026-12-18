import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type PhysicalSchema,
  composeSchema,
  metadataSchema,
  normalizeSchema,
  physicalChecksum,
  reconcileMetadata,
  registrySchema,
} from './normalize-schema'

const physical: PhysicalSchema = {
  schema: [
    {
      name: 'events',
      schemaName: 'public',
      description: 'PG table',
      columns: [
        {
          name: 'at',
          type: 'timestamp with time zone',
          dataType: 'timestamp with time zone',
          description: 'PG column',
          null: false,
          default: null,
          primary: false,
          unique: false,
        },
        {
          name: 'id',
          type: 'integer',
          dataType: 'integer',
          description: null,
          null: false,
          default: '1',
          primary: true,
          unique: true,
        },
      ],
    },
  ],
  relations: [
    {
      fromTable: 'events',
      fromSchema: 'public',
      fromColumn: 'at',
      toTable: 'external',
      toSchema: 'other',
      toColumn: 'b',
      constraintName: 'composite',
    },
    {
      fromTable: 'events',
      fromSchema: 'public',
      fromColumn: 'id',
      toTable: 'external',
      toSchema: 'other',
      toColumn: 'a',
      constraintName: 'composite',
    },
  ],
}

test('canonicalizes ordering, hashes represented structure and preserves FK pairs', () => {
  const multiple = structuredClone(physical)
  multiple.schema.push({ ...physical.schema[0], name: 'another' })
  const reordered = structuredClone(multiple)
  reordered.schema.reverse()
  for (const table of reordered.schema) table.columns.reverse()
  reordered.relations.reverse()
  const shuffledProperties = JSON.parse(
    JSON.stringify(reordered),
    (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse())
        : value
  )
  assert.deepEqual(
    normalizeSchema(shuffledProperties),
    normalizeSchema(multiple)
  )
  assert.equal(physicalChecksum(shuffledProperties), physicalChecksum(multiple))
  assert.equal(normalizeSchema(physical).relations.length, 2)
  const addedTable = structuredClone(physical)
  addedTable.schema.push({ ...physical.schema[0], name: 'another' })
  assert.notEqual(physicalChecksum(addedTable), physicalChecksum(physical))
  for (const patch of [
    { name: 'renamed' },
    { type: 'text' },
    { dataType: 'varchar(10)' },
    { null: true },
    { default: 'now()' },
    { primary: true },
    { unique: true },
  ]) {
    const changed = structuredClone(physical)
    Object.assign(changed.schema[0].columns[0], patch)
    if ('name' in patch) changed.relations = []
    assert.notEqual(physicalChecksum(changed), physicalChecksum(physical))
  }
  const swapped = structuredClone(physical)
  swapped.relations[0].toColumn = 'a'
  swapped.relations[1].toColumn = 'b'
  assert.notEqual(physicalChecksum(swapped), physicalChecksum(physical))
  const comments = structuredClone(physical)
  comments.schema[0].description = 'Changed'
  comments.schema[0].columns[0].description = 'Changed column'
  assert.equal(physicalChecksum(comments), physicalChecksum(physical))
})

test('composes explicit empty descriptions, removes overrides and never chooses time automatically', () => {
  const metadata = {
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        description: '',
        time_column: 'at',
        columns: [{ name: 'at', description: '' }],
      },
    ],
  }
  const reconciled = reconcileMetadata(physical, metadata)
  assert.deepEqual(reconciled.invalidMetadata, [])
  const effective = composeSchema(physical, reconciled.metadata)
  assert.equal(effective.schema[0].description, '')
  assert.equal(effective.schema[0].columns[0].description, '')
  assert.equal(effective.schema[0].time_column, 'at')
  const cleared = composeSchema(physical, { tables: [] })
  assert.equal(cleared.schema[0].description, 'PG table')
  assert.equal(cleared.schema[0].columns[0].description, 'PG column')
  assert.equal(cleared.schema[0].time_column, undefined)
})

test('invalidates removed entities and temporal types without transferring renamed settings', () => {
  const metadata = {
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        description: 'Custom',
        time_column: 'at',
        columns: [{ name: 'at', description: 'Custom column' }],
      },
    ],
  }
  for (const type of [
    'date',
    'timestamp without time zone',
    'timestamp with time zone',
  ]) {
    const changed = structuredClone(physical)
    changed.schema[0].columns[0].type = type
    assert.equal(reconcileMetadata(changed, metadata).invalidMetadata.length, 0)
  }
  for (const type of ['text', 'ARRAY', 'integer', 'USER-DEFINED']) {
    const changed = structuredClone(physical)
    changed.schema[0].columns[0].type = type
    const result = reconcileMetadata(changed, metadata)
    assert.equal(
      result.metadata.tables[0].columns[0].description,
      'Custom column'
    )
    assert.equal(result.metadata.tables[0].time_column, undefined)
    assert.equal(result.invalidMetadata[0].reason, 'invalid_temporal_type')
  }
  const removed = reconcileMetadata({ schema: [], relations: [] }, metadata)
  assert.equal(removed.invalidMetadata.length, 3)
  assert.deepEqual(removed.metadata.tables, [])
  assert.deepEqual(
    reconcileMetadata(physical, removed.metadata).metadata.tables,
    []
  )
  const renamed = structuredClone(physical)
  renamed.schema[0].columns[0].name = 'renamed'
  const result = reconcileMetadata(renamed, metadata)
  assert.equal(result.invalidMetadata.length, 2)
  assert.equal(result.metadata.tables[0].description, 'Custom')
})

test('rejects duplicate/unknown fields and inconsistent registry context', () => {
  const table = { schemaName: 'public', name: 'events', columns: [] }
  assert.equal(
    metadataSchema.safeParse({ tables: [table, table] }).success,
    false
  )
  assert.equal(
    metadataSchema.safeParse({ tables: [{ ...table, extra: 1 }] }).success,
    false
  )
  assert.equal(
    metadataSchema.safeParse({
      tables: [
        {
          ...table,
          columns: [
            { name: 'at', description: 'a' },
            { name: 'at', description: 'b' },
          ],
        },
      ],
    }).success,
    false
  )
  const now = new Date().toISOString()
  const document = {
    physicalSchema: normalizeSchema(physical),
    metadata: { tables: [] },
    invalidMetadata: [],
    effectiveSchema: composeSchema(normalizeSchema(physical), { tables: [] }),
    physicalChecksum: physicalChecksum(physical),
    version: 1,
    revision: 1,
    createdAt: now,
    updatedAt: now,
    lastSyncedAt: now,
  }
  assert.equal(registrySchema.safeParse(document).success, true)
  assert.equal(
    registrySchema.safeParse({
      ...document,
      effectiveSchema: { schema: [], relations: [] },
    }).success,
    false
  )
  assert.equal(
    registrySchema.safeParse({
      ...document,
      metadata: { tables: [{ ...table, name: 'missing' }] },
    }).success,
    false
  )
})
