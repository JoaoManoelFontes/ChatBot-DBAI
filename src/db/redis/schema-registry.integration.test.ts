import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'

test(
  'disposable PostgreSQL/Redis: snapshot, CAS, concurrent sync and persistence errors',
  {
    skip: process.env.SCHEMA_INTEGRATION_TEST !== '1',
  },
  async t => {
    const database = new URL(process.env.DATABASE_URL ?? '')
    const cache = new URL(process.env.REDIS_URL ?? '')
    assert.equal(database.hostname, '127.0.0.1')
    assert.equal(database.port, '15432')
    assert.equal(database.pathname, '/schema_test')
    assert.equal(cache.hostname, '127.0.0.1')
    assert.equal(cache.port, '16379')
    const { pg } = await import('../pg/pg-client')
    const { redis, getQueryByQuestion, storeQueryForQuestion } = await import(
      './redis-client'
    )
    const { registryKey, requireSchemaRegistry, publishSchemaRegistry } =
      await import('./schema-registry')
    const { synchronizeSchema, replaceSchemaMetadata } = await import(
      '../../services/schema-management-service'
    )
    const { getDatabaseSchemaWithRelations } = await import(
      '../../utils/get-json-db-schema'
    )
    t.after(async () => {
      try {
        await pg.unsafe('DROP TABLE IF EXISTS public.schema_fixture')
      } finally {
        redis.disconnect()
        await pg.end({ timeout: 0 })
      }
    })
    if (redis.status !== 'ready')
      await new Promise<void>((resolve, reject) => {
        redis.once('ready', resolve)
        redis.once('error', reject)
      })
    const logger = { info() {}, error() {} }
    await redis.del(registryKey)
    await pg.unsafe(
      'CREATE TABLE public.schema_fixture (id integer PRIMARY KEY, at timestamptz, label text)'
    )
    await pg.begin('isolation level repeatable read read only', async sql => {
      const mode = await sql`SHOW transaction_read_only`
      const isolation = await sql`SHOW transaction_isolation`
      assert.equal(mode[0].transaction_read_only, 'on')
      assert.equal(isolation[0].transaction_isolation, 'repeatable read')
      const before = await getDatabaseSchemaWithRelations(sql)
      await pg.unsafe(
        'ALTER TABLE public.schema_fixture ADD COLUMN added integer'
      )
      const after = await getDatabaseSchemaWithRelations(sql)
      assert.deepEqual(after, before)
    })
    const initial = await Promise.all([
      synchronizeSchema('manual', logger),
      synchronizeSchema('manual', logger),
    ])
    assert.equal(initial.filter(result => result.changed).length, 1)
    const first = await requireSchemaRegistry()
    assert.equal(first.version, 1)
    assert.equal(first.revision, 1)
    assert.equal(await redis.ttl(registryKey), -1)
    assert.equal(await publishSchemaRegistry(null, first), false)
    const bytes = await redis.get(registryKey)
    assert.equal((await synchronizeSchema('manual', logger)).changed, false)
    assert.equal(await redis.get(registryKey), bytes)

    const metadata = {
      tables: [
        {
          schemaName: 'public',
          enabled: true,
          name: 'schema_fixture',
          description: 'Custom',
          time_column: 'at',
          columns: [{ name: 'label', enabled: true, description: 'Label' }],
        },
      ],
    }
    const competing = await Promise.allSettled([
      replaceSchemaMetadata(first.revision, metadata),
      replaceSchemaMetadata(first.revision, {
        tables: [{ ...metadata.tables[0], description: 'Other' }],
      }),
    ])
    assert.equal(
      competing.filter(result => result.status === 'fulfilled').length,
      1
    )
    const second = await requireSchemaRegistry()
    assert.equal(second.revision, 2)
    assert.equal(second.version, 2)

    // Force a real administrative commit between sync's read/capture and Lua CAS.
    await pg.unsafe(
      'ALTER TABLE public.schema_fixture ADD COLUMN concurrent integer'
    )
    const evalOriginal = redis.eval.bind(redis)
    let competingWrite = false
    let publications = 0
    const evalMock = t.mock.method(redis, 'eval', (async (
      ...args: unknown[]
    ) => {
      publications++
      if (!competingWrite) {
        competingWrite = true
        await replaceSchemaMetadata(second.revision, {
          tables: [{ ...metadata.tables[0], description: 'Concurrent' }],
        })
      }
      return Reflect.apply(evalOriginal, redis, args)
    }) as typeof redis.eval)
    let synchronized = await synchronizeSchema('manual', logger)
    evalMock.mock.restore()
    assert.ok(publications >= 3)
    assert.equal(
      synchronized.registry.metadata.tables[0].description,
      'Concurrent'
    )
    assert.ok(
      synchronized.registry.physicalSchema.schema[0].columns.some(
        c => c.name === 'concurrent'
      )
    )
    await pg.unsafe(
      'ALTER TABLE public.schema_fixture ADD COLUMN older integer'
    )
    let newerPublished = false
    const syncRace = t.mock.method(redis, 'eval', (async (
      ...args: unknown[]
    ) => {
      if (!newerPublished) {
        newerPublished = true
        await pg.unsafe(
          'ALTER TABLE public.schema_fixture ADD COLUMN newer integer'
        )
        await synchronizeSchema('manual', logger)
      }
      return Reflect.apply(evalOriginal, redis, args)
    }) as typeof redis.eval)
    synchronized = await synchronizeSchema('manual', logger)
    syncRace.mock.restore()
    assert.equal(synchronized.changed, false)
    assert.ok(
      synchronized.registry.physicalSchema.schema[0].columns.some(
        c => c.name === 'newer'
      )
    )
    assert.equal(await redis.ttl(registryKey), -1)
    const committed = await redis.get(registryKey)
    await assert.rejects(
      publishSchemaRegistry(synchronized.registry, {
        ...synchronized.registry,
        effectiveSchema: { schema: [], relations: [] },
      })
    )
    assert.equal(await redis.get(registryKey), committed)

    const identity = {
      createdAt: synchronized.registry.createdAt,
      version: synchronized.registry.version,
    }
    await storeQueryForQuestion(
      ' Test ',
      'SELECT 1',
      { param: [] },
      'table',
      identity,
      false
    )
    const cached = await getQueryByQuestion('test', identity)
    assert.ok(cached)
    assert.equal(
      await getQueryByQuestion('test', {
        ...identity,
        version: identity.version + 1,
      }),
      null
    )
    assert.equal(await redis.ttl(registryKey), -1)

    await t.test(
      'atomic cache effects suppress stale identities and preserve captured hits',
      async () => {
        const document = synchronized.registry
        const key = `grafana_question_cache:${identity.createdAt}:v${identity.version}:${createHash('sha256').update('atomic').digest('hex')}`
        const publish = () =>
          storeQueryForQuestion(
            'atomic',
            'SELECT 1',
            { param: [] },
            'table',
            identity,
            false
          )
        await publish()
        const content = await redis.get(key)
        assert.ok(content)
        assert.equal(JSON.parse(content).timeRangeApplied, false)
        assert.ok((await redis.ttl(key)) > 3500)
        for (const replacement of [
          JSON.stringify({ ...document, version: document.version + 1 }),
          JSON.stringify({
            ...document,
            createdAt: '2027-01-01T00:00:00.000Z',
          }),
          null,
          '{}',
          '{invalid',
          JSON.stringify({ ...document, metadata: null }),
        ]) {
          await redis.set(registryKey, JSON.stringify(document))
          await redis.expire(key, 60)
          let effects = 0
          const race = t.mock.method(redis, 'eval', (async (
            ...args: unknown[]
          ) => {
            effects++
            if (replacement === null) await redis.del(registryKey)
            else await redis.set(registryKey, replacement)
            return Reflect.apply(evalOriginal, redis, args)
          }) as typeof redis.eval)
          try {
            // The registry changes after cache GET and before the atomic renewal.
            assert.ok(await getQueryByQuestion('atomic', identity))
            assert.ok((await redis.ttl(key)) <= 60)
            assert.ok((await redis.ttl(key)) > 50)
            // A later publication must leave both contents and TTL unchanged.
            await storeQueryForQuestion(
              'atomic',
              'SELECT 2',
              { param: [] },
              'table',
              identity,
              false
            )
            assert.equal(await redis.get(key), content)
            assert.ok((await redis.ttl(key)) <= 60)
            assert.equal(effects, 2)
          } finally {
            race.mock.restore()
          }
        }
        await redis.set(
          registryKey,
          JSON.stringify({ ...document, revision: document.revision + 1 })
        )
        assert.ok(await getQueryByQuestion('atomic', identity))
        assert.ok((await redis.ttl(key)) > 3500)
        await storeQueryForQuestion(
          'atomic',
          'SELECT 3',
          { param: [] },
          'table',
          identity,
          false
        )
        assert.equal(JSON.parse((await redis.get(key)) ?? '').query, 'SELECT 3')
        const legacy = { ...JSON.parse(content), timeRangeApplied: undefined }
        await redis.set(key, JSON.stringify(legacy), 'EX', 60)
        assert.equal(await getQueryByQuestion('atomic', identity), null)
        assert.ok((await redis.ttl(key)) <= 60)
        assert.equal(await redis.get(key), JSON.stringify(legacy))
        await redis.set(registryKey, JSON.stringify(document))
        await redis.del(key)
      }
    )

    // These CONFIG changes are restricted by the explicit disposable-host guards.
    const originalMemory = (await redis.config('GET', 'maxmemory')) as string[]
    const originalPolicy = (await redis.config(
      'GET',
      'maxmemory-policy'
    )) as string[]
    try {
      await redis.config('SET', 'maxmemory-policy', 'noeviction')
      await redis.config('SET', 'maxmemory', '1')
      await assert.rejects(
        replaceSchemaMetadata(synchronized.registry.revision, { tables: [] })
      )
      assert.equal(await redis.get(registryKey), committed)
    } finally {
      await redis.config('SET', 'maxmemory', originalMemory[1])
      await redis.config('SET', 'maxmemory-policy', originalPolicy[1])
    }
    // Leave the registry for the documented container-recreation check.
  }
)
