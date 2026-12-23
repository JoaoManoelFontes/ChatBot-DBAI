import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fastify } from 'fastify'
import {
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import Redis from 'ioredis'
import { physicalChecksum } from '../utils/normalize-schema'

test('question administration preserves cache and registry contracts', async t => {
  process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
  process.env.REDIS_URL = 'redis://127.0.0.1:1'
  process.env.OPENAI_API_KEY = 'test-not-a-real-key'
  t.mock.method(Redis.prototype, 'connect', async () => {})
  const { redis } = await import('../db/redis/redis-client')
  const { registryKey } = await import('../db/redis/schema-registry')
  const { questionManagementRoute } = await import(
    '../routes/question-management-route'
  )
  const { invalidateQuestion } = await import('./question-management-service')
  t.after(() => redis.disconnect())
  const physical = { schema: [], relations: [] }
  const registry = {
    physicalSchema: physical,
    metadata: { tables: [] },
    invalidMetadata: [],
    effectiveSchema: physical,
    physicalChecksum: physicalChecksum(physical),
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSyncedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 2,
  }
  let registryValue: string | null = JSON.stringify(registry)
  const cache = new Map<string, string>()
  const ttls = new Map<string, number>()
  const calls: string[] = []
  let batches: [string, string[]][] = []
  let afterBatch = () => {}
  let scanError = false
  let deleteError = false
  let pipelineError = false
  let commandError = false
  let registryError = false

  function key(
    n: number,
    version = registry.version,
    date = registry.createdAt
  ) {
    return `grafana_question_cache:${date}:v${version}:${n.toString(16).padStart(64, '0')}`
  }
  function add(n: number, question = 'Vendas por produto', ttl = 120) {
    cache.set(
      key(n),
      JSON.stringify({
        question,
        query: 'SELECT 1',
        params: { param: [] },
        type: 'table',
        timeRangeApplied: false,
        schemaVersion: registry.version,
        registryCreatedAt: registry.createdAt,
      })
    )
    ttls.set(key(n), ttl)
    return key(n)
  }
  function reset() {
    registryValue = JSON.stringify(registry)
    cache.clear()
    ttls.clear()
    calls.length = 0
    batches = [['0', []]]
    afterBatch = () => {}
    scanError = false
    deleteError = false
    pipelineError = false
    commandError = false
    registryError = false
  }
  t.mock.method(redis, 'get', async (name: string) => {
    calls.push('get')
    assert.equal(name, registryKey)
    if (registryError) throw new Error('PRIVATE_CONNECTION')
    return registryValue
  })
  const scan = t.mock.method(redis, 'scan', async () => {
    calls.push('scan')
    if (scanError) throw new Error('PRIVATE_CONNECTION')
    return batches.shift() ?? ['0', []]
  })
  t.mock.method(redis, 'pipeline', (() => {
    const commands: { name: 'get' | 'ttl'; key: string }[] = []
    const pipeline = {
      get(name: string) {
        commands.push({ name: 'get', key: name })
        return this
      },
      ttl(name: string) {
        commands.push({ name: 'ttl', key: name })
        return this
      },
      async exec() {
        calls.push('pipeline')
        if (pipelineError) throw new Error('PRIVATE_CONNECTION')
        const results = commands.map(command => [
          commandError ? new Error('PRIVATE_COMMAND') : null,
          command.name === 'get'
            ? (cache.get(command.key) ?? null)
            : (ttls.get(command.key) ?? -2),
        ])
        afterBatch()
        return results
      },
    }
    return pipeline
  }) as unknown as typeof redis.pipeline)
  t.mock.method(redis, 'del', async (...keys: string[]) => {
    calls.push('del')
    if (deleteError) throw new Error('PRIVATE_DELETE')
    let removed = 0
    for (const name of keys) {
      if (cache.delete(name)) removed++
      ttls.delete(name)
    }
    return removed
  })
  for (const method of [
    'eval',
    'expire',
    'set',
    'keys',
    'flushdb',
    'flushall',
  ] as const)
    t.mock.method(redis, method, () => {
      assert.fail(`Administrative reads must not invoke ${method}`)
    })

  const logs: string[] = []
  const app = fastify({
    maxParamLength: 512,
    disableRequestLogging: true,
    logger: {
      stream: { write: (line: string) => logs.push(line) },
    },
  })
  app.setValidatorCompiler(validatorCompiler)
  app.setSerializerCompiler(serializerCompiler)
  app.register(questionManagementRoute)
  t.after(() => app.close())
  const get = (query = '') =>
    app.inject({ method: 'GET', url: `/questions${query}` })

  await t.test('empty cache and no read side effects', async () => {
    reset()
    const response = await get()
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { questions: [], nextCursor: null })
    assert.deepEqual(calls, ['get', 'scan', 'get'])
    assert.deepEqual(scan.mock.calls.at(-1)?.arguments, [
      '0',
      'MATCH',
      `grafana_question_cache:${registry.createdAt}:v2:*`,
      'COUNT',
      50,
    ])
  })

  await t.test(
    'valid values, observed TTL zero and legacy/invalid/expired omission',
    async () => {
      reset()
      const valid = add(1)
      const zero = add(2, 'Último segundo', 0)
      const legacy = add(3)
      const value = JSON.parse(cache.get(legacy) ?? '')
      value.question = undefined
      cache.set(legacy, JSON.stringify(value))
      const malformed = add(4)
      cache.set(malformed, '{')
      const expired = add(5, 'Expirada', -2)
      const missing = key(6)
      const permanent = add(7, 'Sem expiração', -1)
      const obsolete = key(8, 1)
      cache.set(obsolete, cache.get(valid) ?? '')
      ttls.set(obsolete, 50)
      const recreated = key(9, 2, '2025-01-01T00:00:00.000Z')
      cache.set(recreated, cache.get(valid) ?? '')
      ttls.set(recreated, 50)
      const wrongValue = add(10)
      cache.set(
        wrongValue,
        JSON.stringify({
          ...JSON.parse(cache.get(valid) ?? ''),
          schemaVersion: 1,
        })
      )
      batches = [
        [
          '0',
          [
            valid,
            zero,
            legacy,
            malformed,
            expired,
            missing,
            permanent,
            obsolete,
            recreated,
            wrongValue,
          ],
        ],
      ]
      const before = [...cache]
      const expiration = [...ttls]
      const response = await get()
      assert.equal(response.statusCode, 200)
      const result = response.json()
      assert.equal(result.questions.length, 2)
      assert.deepEqual(result.questions[0], {
        id: Buffer.from(valid).toString('base64url'),
        question: 'Vendas por produto',
        query: 'SELECT 1',
        type: 'table',
        schemaVersion: 2,
        ttl: 120,
      })
      assert.equal(result.questions[1].ttl, 0)
      assert.deepEqual([...cache], before)
      assert.deepEqual([...ttls], expiration)
    }
  )

  await t.test(
    'search continues past empty/nonmatching batches and retains oversized batches',
    async () => {
      reset()
      const unrelated = add(1, 'Clientes')
      const first = add(2, 'VENDAS um')
      const second = add(3, 'vendas dois')
      const third = add(4, 'Vendas três')
      batches = [
        ['1', []],
        ['2', [unrelated]],
        ['3', [first, second]],
        ['0', [third]],
      ]
      const response = await get('?limit=1&search=vEnDaS')
      assert.equal(response.statusCode, 200)
      const result = response.json()
      assert.equal(result.questions.length, 2)
      assert.ok(result.nextCursor)
      const page = await get(
        `?limit=1&search=vEnDaS&cursor=${result.nextCursor}`
      )
      assert.equal(page.statusCode, 200)
      assert.equal(page.json().questions[0].question, 'Vendas três')
      assert.equal(page.json().nextCursor, null)
      assert.equal(
        (await get(`?search=other&cursor=${result.nextCursor}`)).statusCode,
        400
      )
      // Search is literal: brackets and wildcards do not become a Redis pattern.
      reset()
      batches = [['0', [add(1, 'Vendas [*]')]]]
      assert.equal((await get('?search=%5B*%5D')).json().questions.length, 1)
    }
  )

  await t.test(
    'rejects invalid input without deleting arbitrary keys',
    async () => {
      reset()
      for (const query of [
        '?limit=0',
        '?limit=101',
        '?limit=1.5',
        '?cursor=bad',
        '?cursor=',
        '?extra=1',
      ]) {
        const response = await get(query)
        assert.equal(response.statusCode, 400, query)
        assert.deepEqual(response.json(), { error: 'invalid_request' })
      }
      for (const value of [
        'bad',
        Buffer.from(registryKey).toString('base64url'),
        Buffer.from('grafana_question_cache:other').toString('base64url'),
      ]) {
        const response = await app.inject({
          method: 'DELETE',
          url: `/questions/${value}`,
        })
        assert.equal(response.statusCode, 400)
      }
      assert.equal(calls.includes('del'), false)
      const invalidCursor = Buffer.from(
        JSON.stringify({
          position: '18446744073709551616',
          createdAt: registry.createdAt,
          version: registry.version,
          search: '',
        })
      ).toString('base64url')
      assert.equal((await get(`?cursor=${invalidCursor}`)).statusCode, 400)
    }
  )

  await t.test(
    'identity changes during and between pages return 409',
    async () => {
      reset()
      const change = { ...registry, version: 3 }
      batches = [['1', [add(1)]]]
      const first = await get('?limit=1')
      const cursor = first.json().nextCursor
      assert.ok(cursor)
      registryValue = JSON.stringify(change)
      assert.deepEqual((await get(`?cursor=${cursor}`)).json(), {
        error: 'schema_changed',
      })
      registryValue = JSON.stringify({
        ...registry,
        createdAt: '2026-02-01T00:00:00.000Z',
      })
      assert.equal((await get(`?cursor=${cursor}`)).statusCode, 409)
      reset()
      batches = [['0', [add(1)]]]
      afterBatch = () => {
        registryValue = JSON.stringify(change)
      }
      assert.equal((await get()).statusCode, 409)
    }
  )

  await t.test(
    'single and global deletion preserve registry and unrelated keys',
    async () => {
      reset()
      const current = add(1)
      const old = key(2, 1)
      cache.set(old, 'legacy')
      cache.set('grafana_question_cache:legacy-key', '{')
      cache.set('unrelated', 'KEEP')
      ttls.set('unrelated', 42)
      const bytes = registryValue
      const id = Buffer.from(current).toString('base64url')
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await app.inject({
          method: 'DELETE',
          url: `/questions/${id}`,
        })
        assert.equal(response.statusCode, 204)
        assert.equal(response.body, '')
      }
      await invalidateQuestion(Buffer.from(old).toString('base64url'))
      assert.equal(cache.has(old), false)
      add(1)
      cache.set(old, 'legacy')
      batches = [
        ['5', []],
        ['6', [current, old]],
        ['0', ['grafana_question_cache:legacy-key']],
      ]
      calls.length = 0
      const response = await app.inject({ method: 'DELETE', url: '/questions' })
      assert.equal(response.statusCode, 204)
      assert.equal(response.body, '')
      assert.deepEqual([...cache], [['unrelated', 'KEEP']])
      assert.equal(ttls.get('unrelated'), 42)
      assert.equal(registryValue, bytes)
      assert.equal(calls.includes('get'), false)
      assert.deepEqual(scan.mock.calls.at(-1)?.arguments, [
        '6',
        'MATCH',
        'grafana_question_cache:*',
        'COUNT',
        100,
      ])
    }
  )

  await t.test(
    'sanitized errors cover registry, scan, pipeline and partial deletion failures',
    async () => {
      for (const mode of [
        'missing',
        'invalid',
        'registry',
        'scan',
        'pipeline',
        'command',
      ]) {
        reset()
        batches = [['0', [add(1)]]]
        if (mode === 'missing') registryValue = null
        if (mode === 'invalid') registryValue = '{}'
        if (mode === 'registry') registryError = true
        if (mode === 'scan') scanError = true
        if (mode === 'pipeline') pipelineError = true
        if (mode === 'command') commandError = true
        const response = await get()
        assert.equal(response.statusCode, 503, mode)
        assert.deepEqual(response.json(), { error: 'infrastructure_failed' })
      }
      reset()
      const first = add(1)
      const second = add(2)
      batches = [
        ['1', [first]],
        ['0', [second]],
      ]
      const failure = t.mock.method(redis, 'del', async (...keys: string[]) => {
        if (keys.includes(second)) throw new Error('PRIVATE_DELETE')
        const before = cache.size
        for (const key of keys) cache.delete(key)
        return before - cache.size
      })
      const response = await app.inject({ method: 'DELETE', url: '/questions' })
      assert.equal(response.statusCode, 503)
      assert.equal(cache.has(first), false)
      assert.equal(cache.has(second), true)
      failure.mock.restore()
      reset()
      deleteError = true
      assert.equal(
        (
          await app.inject({
            method: 'DELETE',
            url: `/questions/${Buffer.from(key(1)).toString('base64url')}`,
          })
        ).statusCode,
        503
      )
      reset()
      registryError = true
      assert.equal(
        (await app.inject({ method: 'DELETE', url: '/questions' })).statusCode,
        204
      )
      assert.equal(logs.join('').includes('PRIVATE_'), false)
      assert.equal(logs.join('').includes('Vendas'), false)
    }
  )
})
