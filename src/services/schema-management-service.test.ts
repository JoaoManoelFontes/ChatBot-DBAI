import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fastify } from 'fastify'
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import Redis from 'ioredis'
import type { PhysicalSchema } from '../utils/normalize-schema'

test('schema service, routes and lifecycle preserve complete registry states', async t => {
  process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
  process.env.REDIS_URL = 'redis://127.0.0.1:1'
  process.env.OPENAI_API_KEY = 'test-not-a-real-key'
  t.mock.method(Redis.prototype, 'connect', async () => {})
  const { pg } = await import('../db/pg/pg-client')
  const { redis } = await import('../db/redis/redis-client')
  const { registryKey, readSchemaRegistry, requireSchemaRegistry } =
    await import('../db/redis/schema-registry')
  const {
    synchronizeSchema,
    replaceSchemaMetadata,
    startSchemaSynchronization,
  } = await import('./schema-management-service')
  const { schemaManagementRoute } = await import(
    '../routes/schema-management-route'
  )
  const { getPostgresSchema } = await import('../routes/get-pg-schema')
  t.after(() => redis.disconnect())
  t.after(() => pg.end({ timeout: 0 }))
  let stored: string | null = null
  let readError = false
  let captureError = false
  let writeMode: 'ok' | 'reject' | 'timeout' | 'conflict' = 'ok'
  let captures = 0
  let captureGate: Promise<void> | undefined
  let beforePublish: (() => Promise<void>) | undefined
  const logs: unknown[] = []
  const logger = {
    info: (entry: unknown) => logs.push(entry),
    error: (entry: unknown) => logs.push(entry),
  }
  let physical: PhysicalSchema = {
    schema: [
      {
        schemaName: 'public',
        name: 'events',
        description: 'PRIVATE_DESCRIPTION',
        columns: [
          {
            name: 'at',
            type: 'date',
            dataType: 'date',
            description: null,
            null: false,
            default: null,
            primary: false,
            unique: false,
          },
        ],
      },
    ],
    relations: [],
  }
  t.mock.method(Redis.prototype, 'get', async (key: string) => {
    assert.equal(key, registryKey)
    if (readError) throw new Error('PRIVATE_CONNECTION')
    return stored
  })
  t.mock.method(
    Redis.prototype,
    'eval',
    async (
      _script: string,
      _count: number,
      key: string,
      version: string,
      createdAt: string,
      value: string
    ) => {
      assert.equal(key, registryKey)
      const callback = beforePublish
      beforePublish = undefined
      await callback?.()
      if (writeMode === 'reject') throw new Error('PRIVATE_DISK_ERROR')
      if (writeMode === 'conflict') return 0
      const current = stored ? JSON.parse(stored) : null
      if (
        current
          ? String(current.version) !== version ||
            current.createdAt !== createdAt
          : version !== ''
      )
        return 0
      stored = String(value)
      if (writeMode === 'timeout')
        throw new Error('PRIVATE_TIMEOUT_AFTER_COMMIT')
      return 1
    }
  )
  t.mock.method(pg, 'begin', (async (
    mode: string,
    callback: (sql: unknown) => Promise<unknown>
  ) => {
    captures++
    await captureGate
    assert.equal(mode, 'isolation level repeatable read read only')
    if (captureError) throw new Error('PRIVATE_DATABASE_ERROR')
    let queryIndex = 0
    const rows = [
      physical.schema.flatMap(table =>
        table.columns.map(column => ({
          table_name: table.name,
          table_schema: table.schemaName,
          table_description: table.description,
          column_name: column.name,
          data_type: column.type,
          detailed_data_type: column.dataType,
          column_description: column.description,
          is_nullable: column.null ? 'YES' : 'NO',
          column_default: column.default,
        }))
      ),
      [],
      [],
    ]
    return callback({ unsafe: async () => rows[queryIndex++] })
  }) as unknown as typeof pg.begin)

  const app = fastify()
  app.setSerializerCompiler(serializerCompiler)
  app.setValidatorCompiler(validatorCompiler)
  app.register(schemaManagementRoute)
  app.register(getPostgresSchema)
  t.after(() => app.close())

  await t.test(
    'creates, preserves no-op timestamps and separates comments from checksum',
    async () => {
      const initial = await synchronizeSchema('manual', logger)
      assert.equal('revision' in initial.registry, false)
      assert.equal(initial.registry.version, 1)
      const bytes = stored
      assert.equal((await synchronizeSchema('manual', logger)).changed, false)
      assert.equal(stored, bytes)
      const changed = await replaceSchemaMetadata(1, {
        tables: [
          {
            name: 'events',
            schemaName: 'public',
            enabled: true,
            description: '',
            time_column: 'at',
            columns: [{ name: 'at', enabled: true, description: 'Custom' }],
          },
        ],
      })
      assert.equal(changed.version, 2)
      assert.equal(changed.physicalChecksum, initial.registry.physicalChecksum)
      assert.equal(changed.lastSyncedAt, initial.registry.lastSyncedAt)
      const configuredBytes = stored
      assert.equal((await synchronizeSchema('manual', logger)).changed, false)
      assert.equal(stored, configuredBytes)
      assert.equal(
        (await replaceSchemaMetadata(2, changed.metadata)).version,
        2
      )
      physical.schema[0].description = 'New PG comment'
      const masked = await synchronizeSchema('manual', logger)
      assert.equal(masked.registry.version, 3)
      const cleared = await replaceSchemaMetadata(3, { tables: [] })
      assert.equal(
        cleared.effectiveSchema.schema[0].description,
        'New PG comment'
      )
      assert.equal(cleared.version, 4)
      physical.schema[0].description = 'Another comment'
      const unmasked = await synchronizeSchema('manual', logger)
      assert.equal(unmasked.registry.version, 5)
      assert.equal(
        unmasked.registry.physicalChecksum,
        initial.registry.physicalChecksum
      )
    }
  )

  await t.test(
    'routes validate bodies, references, versions and keep physical read envelope',
    async () => {
      const baseline = stored
      const current = await requireSchemaRegistry()
      for (const payload of [
        { expectedRevision: current.version, metadata: current.metadata },
        {
          expectedVersion: current.version,
          expectedRevision: current.version,
          metadata: current.metadata,
        },
        ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(expectedVersion => ({
          expectedVersion,
          metadata: current.metadata,
        })),
      ]) {
        const response = await app.inject({
          method: 'PUT',
          url: '/schema/metadata',
          payload,
        })
        assert.equal(response.statusCode, 400)
        assert.equal(stored, baseline)
      }
      const identical = await app.inject({
        method: 'PUT',
        url: '/schema/metadata',
        payload: {
          expectedVersion: current.version,
          metadata: current.metadata,
        },
      })
      assert.equal(identical.statusCode, 200)
      assert.equal('revision' in identical.json(), false)
      assert.equal(stored, baseline)
      for (const metadata of [
        {
          tables: [
            {
              schemaName: 'public',
              enabled: true,
              name: 'missing',
              columns: [],
            },
          ],
        },
        {
          tables: [
            {
              schemaName: 'public',
              enabled: true,
              name: 'events',
              time_column: 'missing',
              columns: [],
            },
          ],
        },
        {
          tables: [
            {
              schemaName: 'public',
              enabled: true,
              name: 'events',
              columns: [{ name: 'missing', enabled: true, description: '' }],
            },
          ],
        },
      ]) {
        const response = await app.inject({
          method: 'PUT',
          url: '/schema/metadata',
          payload: { expectedVersion: current.version, metadata },
        })
        assert.equal(response.statusCode, 422)
        assert.equal(stored, baseline)
      }
      for (const metadata of [
        { tables: [], extra: true },
        {
          tables: Array(2).fill({
            schemaName: 'public',
            enabled: true,
            name: 'events',
            columns: [],
          }),
        },
        {
          tables: [
            {
              schemaName: 'public',
              enabled: true,
              name: 'events',
              columns: Array(2).fill({
                name: 'at',
                enabled: true,
                description: '',
              }),
            },
          ],
        },
      ]) {
        const response = await app.inject({
          method: 'PUT',
          url: '/schema/metadata',
          payload: { expectedVersion: current.version, metadata },
        })
        assert.equal(response.statusCode, 400)
      }
      const conflict = await app.inject({
        method: 'PUT',
        url: '/schema/metadata',
        payload: { expectedVersion: 1, metadata: { tables: [] } },
      })
      assert.equal(conflict.statusCode, 409)
      const count = captures
      for (const url of ['/schema', '/schema/metadata', '/pg/schema']) {
        const response = await app.inject(url)
        assert.equal(response.statusCode, 200)
        assert.equal('revision' in response.json(), false)
        if (url === '/pg/schema')
          assert.deepEqual(response.json(), current.physicalSchema)
      }
      assert.equal(captures, count)
      const manual = await app.inject({ method: 'POST', url: '/schema/sync' })
      assert.equal(manual.statusCode, 200)
      assert.equal(manual.json().changed, false)
      const body = await app.inject({
        method: 'POST',
        url: '/schema/sync',
        payload: {},
      })
      assert.equal(body.statusCode, 400)
    }
  )

  await t.test(
    'two different edits from the same version cannot both publish',
    async () => {
      const current = await requireSchemaRegistry()
      const metadata = (description: string) => ({
        tables: [
          {
            schemaName: 'public',
            name: 'events',
            enabled: true,
            description,
            columns: [],
          },
        ],
      })
      const results = await Promise.allSettled([
        replaceSchemaMetadata(current.version, metadata('First edit')),
        replaceSchemaMetadata(current.version, metadata('Second edit')),
      ])
      assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
      const rejected = results.find(r => r.status === 'rejected')
      assert.equal(rejected?.reason.statusCode, 409)
      assert.equal((await requireSchemaRegistry()).version, current.version + 1)
    }
  )

  await t.test(
    'retains invalid settings without reactivation and clears them on full PUT',
    async () => {
      const previous = await requireSchemaRegistry()
      await replaceSchemaMetadata(previous.version, {
        tables: [
          {
            name: 'events',
            schemaName: 'public',
            enabled: true,
            time_column: 'at',
            columns: [
              {
                name: 'at',
                enabled: true,
                description: 'Retained description',
              },
            ],
          },
        ],
      })
      physical.schema[0].columns[0].type = 'text'
      physical.schema[0].columns[0].dataType = 'text'
      const invalid = (await synchronizeSchema('manual', logger)).registry
      assert.equal(invalid.invalidMetadata[0].reason, 'invalid_temporal_type')
      assert.equal(invalid.metadata.tables[0].columns.length, 1)
      physical.schema[0].columns[0].type = 'date'
      physical.schema[0].columns[0].dataType = 'date'
      const restored = (await synchronizeSchema('manual', logger)).registry
      assert.equal(restored.effectiveSchema.schema[0].time_column, undefined)
      assert.equal(restored.invalidMetadata.length, 1)
      const reactivated = await replaceSchemaMetadata(restored.version, {
        tables: [
          {
            name: 'events',
            schemaName: 'public',
            enabled: true,
            time_column: 'at',
            columns: [],
          },
        ],
      })
      assert.equal(reactivated.invalidMetadata.length, 0)
      physical = { schema: [], relations: [] }
      const removed = (await synchronizeSchema('manual', logger)).registry
      assert.equal(removed.invalidMetadata.length, 1)
      const cleared = await replaceSchemaMetadata(removed.version, {
        tables: [],
      })
      assert.equal(cleared.invalidMetadata.length, 0)
      assert.equal(cleared.version, removed.version + 1)
    }
  )

  await t.test(
    'CAS conflicts recapture and never overwrite competing PUTs',
    async () => {
      physical.schema = [
        {
          name: 'events',
          schemaName: 'public',
          description: null,
          columns: [
            {
              name: 'at',
              type: 'date',
              dataType: 'date',
              description: null,
              null: true,
              default: null,
              primary: false,
              unique: false,
            },
          ],
        },
      ]
      await synchronizeSchema('manual', logger)
      const current = await requireSchemaRegistry()
      physical.schema[0].description = 'Changed during capture'
      beforePublish = async () => {
        await replaceSchemaMetadata(current.version, {
          tables: [
            {
              name: 'events',
              schemaName: 'public',
              enabled: true,
              description: 'Concurrent override',
              columns: [],
            },
          ],
        })
      }
      const count = captures
      const result = await synchronizeSchema('manual', logger)
      assert.equal(captures, count + 2)
      assert.equal(
        result.registry.effectiveSchema.schema[0].description,
        'Concurrent override'
      )
      const before = stored
      physical.schema[0].description = 'Force write'
      writeMode = 'conflict'
      const start = captures
      await assert.rejects(synchronizeSchema('manual', logger), {
        statusCode: 409,
      })
      assert.equal(captures, start + 3)
      assert.equal(stored, before)
      writeMode = 'ok'
    }
  )

  await t.test(
    'visibility PUT rejects lost flags, retains pending protections and restores only visibility',
    async () => {
      const initial = await requireSchemaRegistry()
      const savedPhysical = structuredClone(physical)
      const configured = {
        schemaName: 'public',
        name: 'events',
        enabled: false,
        time_column: 'at',
        description: 'Hidden override',
        columns: [{ name: 'at', enabled: false, description: 'Hidden date' }],
      }
      const hidden = await replaceSchemaMetadata(initial.version, {
        tables: [configured],
      })
      assert.deepEqual(hidden.effectiveSchema.schema, [])
      assert.equal(hidden.physicalChecksum, initial.physicalChecksum)
      const edited = await replaceSchemaMetadata(hidden.version, {
        tables: [{ ...configured, description: 'Changed while hidden' }],
      })
      assert.deepEqual(edited.effectiveSchema, hidden.effectiveSchema)
      assert.equal(edited.version, hidden.version + 1)
      physical.schema[0].description = 'Hidden physical change'
      physical.schema[0].columns[0].description = 'Another hidden change'
      const synced = (await synchronizeSchema('manual', logger)).registry
      assert.deepEqual(synced.effectiveSchema, edited.effectiveSchema)
      assert.equal(synced.version, edited.version + 1)
      const unchanged = stored
      await synchronizeSchema('manual', logger)
      await replaceSchemaMetadata(synced.version, synced.metadata)
      assert.equal(stored, unchanged)
      for (const [metadata, status] of [
        [{ tables: [] }, 422],
        [{ tables: [{ ...configured, columns: [] }] }, 422],
        [{ tables: [{ ...configured, enabled: undefined }] }, 400],
        [{ tables: [{ ...configured, columns: [{ name: 'at' }] }] }, 400],
      ] as const) {
        const before = stored
        const response = await app.inject({
          method: 'PUT',
          url: '/schema/metadata',
          payload: { expectedVersion: synced.version, metadata },
        })
        assert.equal(response.statusCode, status)
        assert.equal(stored, before)
      }
      assert.equal(
        (
          await app.inject({
            method: 'PUT',
            url: '/schema/metadata',
            payload: {
              expectedVersion: hidden.version,
              metadata: { tables: [configured] },
            },
          })
        ).statusCode,
        409
      )
      physical = { schema: [], relations: [] }
      let removed = (await synchronizeSchema('manual', logger)).registry
      assert.equal(
        removed.invalidMetadata.filter(i => i.field === 'enabled').length,
        2
      )
      const pending = {
        ...configured,
        description: undefined,
        time_column: undefined,
        columns: [{ name: 'at', enabled: false }],
      }
      for (const entry of [
        { ...pending, enabled: true },
        { ...pending, name: 'invented' },
        { ...pending, description: 'New invalid override' },
        { ...pending, time_column: 'at' },
        { ...pending, columns: [{ name: 'at', enabled: true }] },
        { ...pending, columns: [{ name: 'invented', enabled: true }] },
      ]) {
        const before = stored
        await assert.rejects(
          replaceSchemaMetadata(removed.version, { tables: [entry] }),
          { statusCode: 422 }
        )
        assert.equal(stored, before)
      }
      removed = await replaceSchemaMetadata(removed.version, {
        tables: [pending],
      })
      assert.equal(removed.invalidMetadata.length, 2)
      physical = savedPhysical
      const restored = (await synchronizeSchema('manual', logger)).registry
      assert.equal(restored.metadata.tables[0].enabled, false)
      assert.equal(restored.metadata.tables[0].columns[0].enabled, false)
      assert.deepEqual(restored.effectiveSchema.schema, [])
      assert.equal(restored.metadata.tables[0].time_column, undefined)
      const tableOnly = await replaceSchemaMetadata(restored.version, {
        tables: [{ ...pending, enabled: true }],
      })
      assert.deepEqual(tableOnly.effectiveSchema.schema[0].columns, [])
      const shown = await replaceSchemaMetadata(tableOnly.version, {
        tables: [
          {
            ...pending,
            enabled: true,
            columns: [{ name: 'at', enabled: true }],
          },
        ],
      })
      assert.equal(shown.effectiveSchema.schema[0].columns.length, 1)
      assert.equal(shown.effectiveSchema.schema[0].time_column, undefined)

      // A removed table may retain only a column-level protection.
      await replaceSchemaMetadata(shown.version, {
        tables: [{ ...pending, enabled: true }],
      })
      physical = { schema: [], relations: [] }
      removed = (await synchronizeSchema('manual', logger)).registry
      assert.equal(removed.invalidMetadata.length, 1)
      await replaceSchemaMetadata(removed.version, {
        tables: [{ ...pending, enabled: true }],
      })
      physical = savedPhysical
      const columnRestored = (await synchronizeSchema('manual', logger))
        .registry
      assert.equal(columnRestored.effectiveSchema.schema[0].columns.length, 0)
      const enabled = await replaceSchemaMetadata(columnRestored.version, {
        tables: [
          {
            ...pending,
            enabled: true,
            columns: [{ name: 'at', enabled: true }],
          },
        ],
      })
      await replaceSchemaMetadata(enabled.version, { tables: [] })

      const before = stored
      const legacy = JSON.parse(stored ?? '')
      legacy.metadata = {
        tables: [
          {
            schemaName: 'public',
            name: 'events',
            columns: [{ name: 'at', description: 'Legacy' }],
          },
        ],
      }
      legacy.effectiveSchema.schema[0].columns[0].description = 'Legacy'
      stored = JSON.stringify(legacy)
      for (const url of ['/schema', '/schema/metadata']) {
        const response = await app.inject(url)
        assert.equal(response.statusCode, 200)
        assert.equal(response.json().metadata.tables[0].enabled, true)
        assert.equal(
          response.json().metadata.tables[0].columns[0].enabled,
          true
        )
      }
      stored = before
      // Leave an override so the existing write-failure checks exercise a write.
      const current = await requireSchemaRegistry()
      await replaceSchemaMetadata(current.version, {
        tables: [
          {
            schemaName: 'public',
            name: 'events',
            enabled: true,
            description: 'Override',
            columns: [],
          },
        ],
      })
    }
  )

  await t.test(
    'failures preserve registry; uncertain commits are idempotent on explicit retry',
    async () => {
      let current = await requireSchemaRegistry()
      const before = stored
      captureError = true
      const response = await app.inject({ method: 'POST', url: '/schema/sync' })
      assert.equal(response.statusCode, 503)
      assert.equal(stored, before)
      captureError = false
      writeMode = 'reject'
      await assert.rejects(
        replaceSchemaMetadata(current.version, { tables: [] })
      )
      assert.equal(stored, before)
      writeMode = 'timeout'
      await assert.rejects(
        replaceSchemaMetadata(current.version, { tables: [] })
      )
      writeMode = 'ok'
      current = await requireSchemaRegistry()
      const committed = stored
      const retried = await replaceSchemaMetadata(current.version, {
        tables: [],
      })
      assert.equal(retried.version, current.version)
      assert.equal(stored, committed)
      for (const value of [null, '{}', '{invalid']) {
        stored = value
        for (const url of ['/schema', '/schema/metadata', '/pg/schema']) {
          assert.equal((await app.inject(url)).statusCode, 503)
        }
      }
      stored = committed
      readError = true
      assert.equal((await app.inject('/schema')).statusCode, 503)
      readError = false
      assert.equal(JSON.stringify(logs).includes('PRIVATE_'), false)
      assert.ok(logs.some(entry => JSON.stringify(entry).includes('unchanged')))
    }
  )

  await t.test(
    'startup degrades gracefully; timer is disabled, serial and cancellable',
    async () => {
      captureError = true
      const count = captures
      const stopDisabled = await startSchemaSynchronization(0, logger)
      assert.equal(captures, count + 1)
      stopDisabled()
      assert.ok(await readSchemaRegistry())
      stored = null
      const stopMissing = await startSchemaSynchronization(0, logger)
      stopMissing()
      assert.equal((await app.inject('/schema')).statusCode, 503)
      readError = true
      const stopUnavailable = await startSchemaSynchronization(0, logger)
      stopUnavailable()
      readError = false
      captureError = false
      await synchronizeSchema('manual', logger)
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const before = captures
      const stop = await startSchemaSynchronization(1, logger)
      assert.equal(captures, before + 1)
      let releaseCapture = () => {}
      captureGate = new Promise<void>(resolve => {
        releaseCapture = resolve
      })
      t.mock.timers.tick(1000)
      for (let i = 0; i < 30; i++) await Promise.resolve()
      assert.equal(captures, before + 2)
      t.mock.timers.tick(10000)
      assert.equal(captures, before + 2)
      stop()
      releaseCapture()
      captureGate = undefined
      for (let i = 0; i < 30; i++) await Promise.resolve()
      t.mock.timers.tick(10000)
      assert.equal(captures, before + 2)
      t.mock.timers.reset()
    }
  )
})
