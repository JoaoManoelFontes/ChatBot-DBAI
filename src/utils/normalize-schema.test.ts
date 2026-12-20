import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type PhysicalSchema,
  composeSchema,
  metadataSchema,
  metadataWriteSchema,
  normalizeMetadata,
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

test('visibility is reversible, preserves sources and suspends only the temporal projection', () => {
  const source = structuredClone(physical)
  const checksum = physicalChecksum(source)
  const metadata = normalizeMetadata({
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        time_column: 'at',
        columns: [{ name: 'at', enabled: false }],
      },
    ],
  })
  const originalMetadata = structuredClone(metadata)
  const hiddenColumn = composeSchema(source, metadata)
  assert.deepEqual(
    hiddenColumn.schema[0].columns.map(c => c.name),
    ['id']
  )
  assert.equal(hiddenColumn.schema[0].time_column, undefined)
  assert.equal(metadata.tables[0].time_column, 'at')
  metadata.tables[0].enabled = false
  assert.deepEqual(composeSchema(source, metadata).schema, [])
  metadata.tables[0].enabled = true
  assert.deepEqual(composeSchema(source, metadata), hiddenColumn)
  metadata.tables[0].columns.push({ name: 'id', enabled: false })
  assert.deepEqual(composeSchema(source, metadata).schema[0].columns, [])
  metadata.tables[0].columns = [{ name: 'at', enabled: true }]
  assert.equal(composeSchema(source, metadata).schema[0].time_column, 'at')
  assert.deepEqual(source, physical)
  assert.equal(physicalChecksum(source), checksum)
  assert.deepEqual(originalMetadata.tables[0].columns, [
    { name: 'at', enabled: false },
  ])
  assert.equal(
    normalizeMetadata({
      tables: [
        { schemaName: 'public', name: 'events', columns: [{ name: 'id' }] },
      ],
    }).tables[0].columns[0].enabled,
    true
  )
  assert.equal(metadataWriteSchema.safeParse(originalMetadata).success, true)
  assert.equal(
    metadataWriteSchema.safeParse({
      tables: [{ schemaName: 'public', name: 'events', columns: [] }],
    }).success,
    false
  )
})

test('filters whole composite FKs by complete identity and unavailable endpoints', () => {
  const source = structuredClone(physical)
  source.schema.push({
    ...structuredClone(source.schema[0]),
    schemaName: 'other',
    name: 'external',
    columns: ['a', 'b'].map(name => ({ ...source.schema[0].columns[0], name })),
  })
  source.schema.push({ ...structuredClone(source.schema[0]), name: 'another' })
  source.relations.push(
    ...source.relations.map(r => ({ ...r, fromTable: 'another' }))
  )
  assert.equal(composeSchema(source, { tables: [] }).relations.length, 4)
  const effective = composeSchema(source, {
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        columns: [{ name: 'at', enabled: false }],
      },
    ],
  })
  assert.equal(effective.relations.length, 2)
  assert.ok(effective.relations.every(r => r.fromTable === 'another'))
  assert.equal(composeSchema(physical, { tables: [] }).relations.length, 0)
  assert.equal(
    composeSchema(source, {
      tables: [
        { schemaName: 'other', name: 'external', enabled: false, columns: [] },
      ],
    }).relations.length,
    0
  )
  assert.equal(source.relations.length, 4)
})

test('omits selected descriptions, defaults and FK groups using lexical identifier boundaries', () => {
  for (const name of ['id', 'private.name', 'a+b', 'a"b', 'c[0]', 'área']) {
    const source = structuredClone(physical)
    source.relations = []
    source.schema[0].columns[1].name = name
    for (const text of [
      name,
      `public.events.${name}`,
      `"public"."events"."${name.replace(/"/g, '""')}"`,
    ]) {
      source.schema[0].description = 'Physical fallback'
      source.schema[0].columns[0].description = text
      source.schema[0].columns[0].default = text
      const metadata = {
        tables: [
          {
            schemaName: 'public',
            name: 'events',
            description: text,
            columns: [{ name, enabled: false }],
          },
        ],
      }
      const effective = composeSchema(source, metadata)
      assert.equal(effective.schema[0].description, null, text)
      assert.equal(effective.schema[0].columns[0].description, null, text)
      assert.equal(effective.schema[0].columns[0].default, null, text)
      assert.equal(metadata.tables[0].description, text)
      assert.equal(source.schema[0].columns[0].default, text)
    }
  }
  const source = structuredClone(physical)
  source.schema[0].description = 'pedido_id and identity'
  const metadata = {
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        columns: [{ name: 'id', enabled: false }],
      },
    ],
  }
  assert.equal(
    composeSchema(source, metadata).schema[0].description,
    source.schema[0].description
  )
  source.schema.push({
    ...structuredClone(source.schema[0]),
    name: 'secret',
    description: null,
  })
  source.schema[0].description = 'public."secret"'
  assert.equal(
    composeSchema(source, {
      tables: [
        { schemaName: 'public', name: 'secret', enabled: false, columns: [] },
      ],
    }).schema[0].description,
    null
  )
  source.relations = [
    {
      fromSchema: 'public',
      fromTable: 'events',
      fromColumn: 'at',
      toSchema: 'public',
      toTable: 'events',
      toColumn: 'at',
      constraintName: '"secret"',
    },
  ]
  assert.equal(
    composeSchema(source, {
      tables: [
        { schemaName: 'public', name: 'secret', enabled: false, columns: [] },
      ],
    }).relations.length,
    0
  )
})

test('recreation restores only disabled flags; rename gets defaults and invalid types stay invalid', () => {
  const metadata = {
    tables: [
      {
        schemaName: 'public',
        name: 'events',
        enabled: false,
        description: 'Original',
        time_column: 'at',
        columns: [
          { name: 'at', enabled: false, description: 'Original column' },
        ],
      },
    ],
  }
  const removed = reconcileMetadata({ schema: [], relations: [] }, metadata)
  assert.equal(
    removed.invalidMetadata.filter(i => i.field === 'enabled').length,
    2
  )
  const restored = reconcileMetadata(
    physical,
    removed.metadata,
    removed.invalidMetadata
  )
  assert.equal(restored.metadata.tables[0].enabled, false)
  assert.equal(restored.metadata.tables[0].columns[0].enabled, false)
  assert.equal(restored.metadata.tables[0].description, undefined)
  assert.equal(restored.metadata.tables[0].time_column, undefined)
  assert.equal(restored.invalidMetadata.length, 3)
  const renamed = structuredClone(physical)
  renamed.schema[0].name = 'renamed'
  renamed.relations = []
  const result = reconcileMetadata(
    renamed,
    removed.metadata,
    removed.invalidMetadata
  )
  assert.equal(
    composeSchema(renamed, result.metadata).schema[0].name,
    'renamed'
  )
  assert.equal(result.invalidMetadata.length, 5)
  const described = structuredClone(physical)
  described.schema[0].description = 'References public.removed'
  const projected = composeSchema(described, { tables: [] }, [
    {
      schemaName: 'public',
      name: 'removed',
      field: 'enabled',
      value: false,
      reason: 'table_removed',
    },
  ])
  assert.equal(projected.schema[0].description, null)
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
