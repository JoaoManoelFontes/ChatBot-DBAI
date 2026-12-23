import assert from 'node:assert/strict'
import { test } from 'node:test'
import Redis from 'ioredis'
import { openai } from '../ai/model'
import {
  composeSchema,
  normalizeMetadata,
  physicalChecksum,
} from '../utils/normalize-schema'
import type { SqlPlan } from './generate-sql-plan'

test('orchestrates generation, backend execution, correction and cache locally', async t => {
  process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
  process.env.REDIS_URL = 'redis://127.0.0.1:1'
  process.env.OPENAI_API_KEY = 'test-not-a-real-key'
  t.mock.method(Redis.prototype, 'connect', async () => {})
  const { pg } = await import('../db/pg/pg-client')
  const { redis } = await import('../db/redis/redis-client')
  const { registryKey } = await import('../db/redis/schema-registry')
  const { getDbaiAnswer } = await import('./get-dbai-answer-service')
  t.after(() => pg.end({ timeout: 0 }))
  t.after(() => redis.disconnect())

  const physical = { schema: [], relations: [] }
  const metadata = { tables: [] }
  const initialRegistry = {
    physicalSchema: physical,
    metadata,
    invalidMetadata: [],
    effectiveSchema: composeSchema(physical, metadata),
    physicalChecksum: physicalChecksum(physical),
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    lastSyncedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  let registry: string | null = JSON.stringify(initialRegistry)
  let onGeneration = () => {}

  const cache = new Map<string, string>()
  const reads: string[] = []
  const writes: unknown[][] = []
  const renewals: unknown[][] = []
  let beforeCacheEffect = () => {}
  t.mock.method(Redis.prototype, 'get', async (key: string) => {
    if (key === registryKey) return registry
    reads.push(key)
    return cache.get(key) ?? null
  })
  t.mock.method(Redis.prototype, 'expire', async (...args: unknown[]) => {
    renewals.push(args)
    return 1
  })
  t.mock.method(
    Redis.prototype,
    'set',
    async (key: string, value: string, ...args: unknown[]) => {
      writes.push([key, value, ...args])
      cache.set(key, value)
      return 'OK'
    }
  )
  t.mock.method(
    Redis.prototype,
    'eval',
    async (
      _script: string,
      count: number,
      registryName: string,
      key: string,
      createdAt: string,
      version: string,
      operation: string,
      value: string
    ) => {
      assert.equal(count, 2)
      assert.equal(registryName, registryKey)
      beforeCacheEffect()
      let current: typeof initialRegistry | null
      try {
        current = JSON.parse(registry ?? 'null')
      } catch {
        return 0
      }
      if (
        !current ||
        current.createdAt !== createdAt ||
        String(current.version) !== version
      )
        return 0
      if (operation === 'publish') return redis.set(key, value, 'EX', 3600)
      return redis.expire(key, 3600)
    }
  )
  t.mock.method(pg, 'unsafe', (() => {
    throw new Error('Questions must not introspect')
  }) as unknown as typeof pg.unsafe)

  const plan: SqlPlan = {
    query: 'SELECT $1 AS value',
    params: ['input'],
    type: 'timeseries',
    timeRangeApplied: false,
  }
  let generated: unknown[] = []
  let failures: unknown[] = []
  let rows: unknown[][] = [['PRIVATE_DATABASE_VALUE']]
  let oid = 25
  const requests: Parameters<typeof openai.doGenerate>[0][] = []
  const executions: { query: string; params: unknown[]; options: unknown }[] =
    []
  const transactions: string[] = []
  const logs: unknown[] = []
  const log = (details: unknown) => {
    logs.push(details)
  }
  t.mock.method(
    openai,
    'doGenerate',
    async (request: Parameters<typeof openai.doGenerate>[0]) => {
      requests.push(request)
      onGeneration()
      return {
        text: JSON.stringify(
          generated.shift() ?? { result: { status: 'plan', plan } }
        ),
        finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1 },
        rawCall: { rawPrompt: '', rawSettings: {} },
      }
    }
  )
  t.mock.method(pg, 'begin', (async (
    mode: string,
    callback: (sql: unknown) => unknown
  ) => {
    transactions.push(mode)
    return callback({
      unsafe(query: string, params: unknown[], options: unknown) {
        executions.push({ query, params, options })
        return {
          async values() {
            const error = failures.shift()
            if (error) throw error
            return Object.assign(rows, {
              columns: [{ name: 'value', type: oid }],
            })
          },
        }
      },
    })
  }) as unknown as typeof pg.begin)

  function reset() {
    registry = JSON.stringify(initialRegistry)
    onGeneration = () => {}
    beforeCacheEffect = () => {}
    cache.clear()
    reads.length = 0
    writes.length = 0
    renewals.length = 0
    requests.length = 0
    executions.length = 0
    transactions.length = 0
    logs.length = 0
    generated = []
    failures = []
    rows = [['PRIVATE_DATABASE_VALUE']]
    oid = 25
  }

  await t.test(
    'cache hit and miss use identical envelopes, binding and visualization',
    async () => {
      reset()
      const params = {
        question: 'Values over time',
        timeRange: { from: '2026-01-01', to: '2026-02-01' },
      }
      const temporalPlan = {
        ...plan,
        timeRangeApplied: true,
        query:
          'SELECT $1 AS value WHERE CURRENT_DATE BETWEEN $2::date AND $3::date',
        params: ['input', params.timeRange.from, params.timeRange.to],
      }
      generated = [{ result: { status: 'plan', plan: temporalPlan } }]
      const miss = await getDbaiAnswer(params, log)
      assert.equal(
        JSON.parse(cache.get(reads[0]) ?? '').question,
        params.question
      )
      // A valid legacy entry without text remains a hit without enrichment.
      const legacy = JSON.parse(cache.get(reads[0]) ?? '')
      legacy.question = undefined
      cache.set(reads[0], JSON.stringify(legacy))
      const hit = await getDbaiAnswer(params, log)
      assert.equal('question' in JSON.parse(cache.get(reads[0]) ?? ''), false)
      assert.deepEqual(hit, miss)
      assert.equal(miss.grafana_result[0].type, 'timeseries')
      assert.equal(requests.length, 1)
      assert.equal(writes.length, 1)
      assert.deepEqual(writes[0].slice(2), ['EX', 3600])
      assert.deepEqual(renewals, [[reads[0], 3600]])
      assert.deepEqual(transactions, ['read only', 'read only'])
      assert.deepEqual(executions[0], {
        query: temporalPlan.query,
        params: temporalPlan.params,
        options: { prepare: true, simple: false },
      })
      assert.equal(
        JSON.stringify(requests).includes('PRIVATE_DATABASE_VALUE'),
        false
      )
      assert.ok(JSON.stringify(requests).includes('2026-01-01'))
      const changed = await getDbaiAnswer(
        { ...params, timeRange: { ...params.timeRange, to: '2026-03-01' } },
        log
      )
      assert.equal(reads[2], reads[0])
      assert.equal(requests.length, 1)
      assert.equal(writes.length, 1)
      assert.equal(changed.generated_sql, temporalPlan.query)
      assert.deepEqual(changed.sql_params.param, [
        'input',
        '2026-01-01',
        '2026-03-01',
      ])
      assert.deepEqual(executions[2].params, changed.sql_params.param)
      const changedFrom = await getDbaiAnswer(
        {
          ...params,
          timeRange: { from: '2025-12-01', to: '2026-04-01' },
        },
        log
      )
      assert.equal(requests.length, 1)
      assert.deepEqual(changedFrom.sql_params.param, [
        'input',
        '2025-12-01',
        '2026-04-01',
      ])
      const original = await getDbaiAnswer(params, log)
      assert.deepEqual(original, miss)
      assert.equal(requests.length, 1)

      await getDbaiAnswer({ question: params.question }, log)
      assert.notEqual(reads[5], reads[0])
      assert.equal(requests.length, 2)
      generated = [{ result: { status: 'plan', plan: temporalPlan } }]
      await getDbaiAnswer({ ...params, question: 'Another question' }, log)
      assert.notEqual(reads[6], reads[0])
      assert.equal(requests.length, 3)
    }
  )

  await t.test(
    'invalidation permits in-flight completion, repopulation and normal regeneration',
    async subtest => {
      reset()
      const { invalidateQuestion, invalidateQuestions } = await import(
        './question-management-service'
      )
      subtest.mock.method(redis, 'scan', async () => ['0', [...cache.keys()]])
      subtest.mock.method(redis, 'del', async (...keys: string[]) => {
        let removed = 0
        for (const key of keys) if (cache.delete(key)) removed++
        return removed
      })
      await getDbaiAnswer({ question: 'Existing question' }, log)
      assert.equal(cache.size, 1)
      let entered = () => {}
      let resume = () => {}
      const started = new Promise<void>(resolve => {
        entered = resolve
      })
      const gate = new Promise<void>(resolve => {
        resume = resolve
      })
      const begin = pg.begin.bind(pg)
      subtest.mock.method(pg, 'begin', (async (
        ...args: Parameters<typeof pg.begin>
      ) => {
        entered()
        await gate
        return begin(...args)
      }) as typeof pg.begin)
      const pending = getDbaiAnswer({ question: 'Concurrent question' }, log)
      await started
      await invalidateQuestions()
      assert.equal(cache.size, 0)
      resume()
      const result = await pending
      assert.equal(cache.size, 1)
      const key = [...cache.keys()][0]
      assert.equal(
        JSON.parse(cache.get(key) ?? '').question,
        'Concurrent question'
      )
      const generatedBefore = requests.length
      assert.deepEqual(
        await getDbaiAnswer({ question: 'Concurrent question' }, log),
        result
      )
      assert.equal(requests.length, generatedBefore)
      await invalidateQuestion(Buffer.from(key).toString('base64url'))
      assert.equal(cache.size, 0)
      assert.deepEqual(
        await getDbaiAnswer({ question: 'Concurrent question' }, log),
        result
      )
      assert.equal(requests.length, generatedBefore + 1)
      assert.equal(cache.size, 1)
    }
  )

  await t.test(
    'rejects unapplied external intervals in generated, cached and corrected plans',
    async () => {
      reset()
      const explicit = {
        ...plan,
        type: 'table',
        query: 'SELECT $1::date AS value',
        params: ['2020-01-01'],
        timeRangeApplied: false,
      }
      const params = {
        question: 'List records',
        timeRange: { from: '2026-01-01', to: '2026-02-01' },
      }
      generated = [{ result: { status: 'plan', plan: explicit } }]
      await assert.rejects(getDbaiAnswer(params, log), {
        code: 'insufficient_information',
      })
      assert.equal(executions.length, 0)
      assert.equal(writes.length, 0)
      assert.equal(requests.length, 1)

      cache.set(
        reads[0],
        JSON.stringify({
          query: explicit.query,
          params: { param: explicit.params },
          type: explicit.type,
          timeRangeApplied: false,
          schemaVersion: initialRegistry.version,
          registryCreatedAt: initialRegistry.createdAt,
        })
      )
      await assert.rejects(getDbaiAnswer(params, log), {
        code: 'insufficient_information',
      })
      assert.equal(executions.length, 0)
      assert.equal(requests.length, 1)
      assert.equal(writes.length, 0)

      reset()
      generated = [{ result: { status: 'plan', plan: explicit } }]
      const withoutRange = await getDbaiAnswer({ question: 'Q' }, log)
      assert.deepEqual(withoutRange.sql_params.param, explicit.params)

      reset()
      const temporal = {
        ...explicit,
        query: 'SELECT $1::date AS value WHERE CURRENT_DATE <= $2::date',
        params: [params.timeRange.from, params.timeRange.to],
        timeRangeApplied: true,
      }
      generated = [temporal, explicit].map(plan => ({
        result: { status: 'plan', plan },
      }))
      failures = [{ code: '42703' }]
      await assert.rejects(getDbaiAnswer(params, log), {
        code: 'insufficient_information',
      })
      assert.equal(executions.length, 1)
      assert.equal(writes.length, 0)
      const serialized = JSON.stringify(requests)
      assert.ok(serialized.includes('List records'))
      assert.equal(serialized.includes('TimeRange:'), false)
      assert.equal(requests.length, 2)
      reset()
      generated = [{ result: { status: 'plan', plan: temporal } }]
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'unsafe_query',
      })
      assert.equal(executions.length, 0)
    }
  )

  await t.test(
    'cache effects use the current identity without changing a captured hit or retrying',
    async () => {
      for (const replacement of [
        { ...initialRegistry, version: 2 },
        { ...initialRegistry, createdAt: '2026-02-01T00:00:00.000Z' },
        null,
      ]) {
        reset()
        await getDbaiAnswer({ question: 'Q' }, log)
        const original = cache.get(reads[0])
        beforeCacheEffect = () => {
          registry = replacement ? JSON.stringify(replacement) : null
        }
        await getDbaiAnswer({ question: 'Q' }, log)
        assert.equal(renewals.length, 0)
        assert.equal(requests.length, 1)
        assert.equal(executions.length, 2)
        assert.equal(cache.get(reads[0]), original)
        assert.equal(writes.length, 1)
      }
      reset()
      beforeCacheEffect = () => {
        registry = JSON.stringify({ ...initialRegistry, version: 1 })
      }
      await getDbaiAnswer({ question: 'Q' }, log)
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(writes.length, 1)
      assert.equal(renewals.length, 1)
      reset()
      beforeCacheEffect = () => {
        registry = JSON.stringify({ ...initialRegistry, version: 2 })
      }
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(writes.length, 0)
      assert.equal(executions.length, 1)
      assert.equal(requests.length, 1)
      reset()
      await getDbaiAnswer({ question: 'Q' }, log)
      const failingEffect = t.mock.method(redis, 'eval', async () => {
        throw new Error('unavailable')
      })
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 1)
      assert.equal(executions.length, 2)
      failingEffect.mock.restore()
    }
  )

  await t.test(
    'rejects invalid temporal bindings before execution',
    async () => {
      const params = {
        question: 'Q',
        timeRange: { from: '2026-01-01', to: '2026-02-01' },
      }
      for (const values of [
        [],
        ['input'],
        [params.timeRange.to, params.timeRange.from],
        ['wrong', params.timeRange.to],
      ]) {
        reset()
        generated = [
          {
            result: {
              status: 'plan',
              plan: {
                ...plan,
                timeRangeApplied: true,
                query: values.length
                  ? `SELECT ${values.map((_, index) => `$${index + 1}`).join(', ')}`
                  : 'SELECT 1 AS value',
                params: values,
              },
            },
          },
        ]
        await assert.rejects(getDbaiAnswer(params, log), {
          code: 'unsafe_query',
        })
        assert.equal(executions.length, 0)
        assert.equal(writes.length, 0)
      }

      reset()
      const temporalPlan = {
        ...plan,
        timeRangeApplied: true,
        query:
          'SELECT $1 AS value WHERE CURRENT_DATE BETWEEN $2::date AND $3::date',
        params: ['input', params.timeRange.from, params.timeRange.to],
      }
      generated = [{ result: { status: 'plan', plan: temporalPlan } }]
      await getDbaiAnswer(params, log)
      const entry = JSON.parse(cache.get(reads[0]) ?? '')
      for (const timeRange of [undefined, {}, { from: 'wrong', to: 'wrong' }]) {
        cache.set(reads[0], JSON.stringify({ ...entry, timeRange }))
        await assert.rejects(getDbaiAnswer(params, log), {
          code: 'unsafe_query',
        })
      }
      assert.equal(executions.length, 1)
      assert.equal(requests.length, 1)
    }
  )

  await t.test(
    'requires a valid registry before cache or model access',
    async () => {
      for (const value of [null, '{}', '{invalid']) {
        reset()
        registry = value
        await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
          code: 'infrastructure_failed',
        })
        assert.equal(requests.length, 0)
        assert.equal(executions.length, 0)
        assert.equal(reads.length, 0)
      }
      reset()
      const getMock = t.mock.method(redis, 'get', async () => {
        throw new Error('Unavailable')
      })
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'infrastructure_failed',
      })
      assert.equal(requests.length, 0)
      assert.equal(executions.length, 0)
      getMock.mock.restore()
    }
  )

  await t.test(
    'incompatible and legacy entries are misses without TTL renewal',
    async () => {
      reset()
      await getDbaiAnswer({ question: 'Q' }, log)
      const key = reads[0]
      const valid = JSON.parse(cache.get(key) ?? '')
      for (const patch of [
        { schemaVersion: undefined },
        { registryCreatedAt: undefined },
        { schemaVersion: 99 },
        { registryCreatedAt: 'another' },
        { query: undefined },
        { params: undefined },
        { type: undefined },
        { timeRangeApplied: undefined },
        { timeRangeApplied: 'false' },
      ]) {
        cache.set(key, JSON.stringify({ ...valid, ...patch }))
        await getDbaiAnswer({ question: 'Q' }, log)
        assert.equal(renewals.length, 0)
      }
      const previousRequests = requests.length
      registry = JSON.stringify({ ...initialRegistry, version: 2 })
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.notEqual(reads.at(-1), key)
      registry = JSON.stringify({
        ...initialRegistry,
        createdAt: '2026-02-01T00:00:00.000Z',
      })
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.notEqual(reads.at(-1), key)
      assert.equal(requests.length, previousRequests + 2)
      assert.equal(cache.has(key), true)
    }
  )

  await t.test(
    'only the captured effective schema reaches generation and correction; later requests see new visibility',
    async () => {
      reset()
      const physical = {
        schema: [
          {
            schemaName: 'public',
            name: 'events',
            description: null,
            columns: ['value', 'PRIVATE_HIDDEN_COLUMN'].map(name => ({
              name,
              type: 'text',
              dataType: 'text',
              description: null,
              null: true,
              default: null,
              primary: false,
              unique: false,
            })),
          },
        ],
        relations: [],
      }
      const metadata = normalizeMetadata({
        tables: [
          {
            schemaName: 'public',
            name: 'events',
            columns: [{ name: 'PRIVATE_HIDDEN_COLUMN', enabled: false }],
          },
        ],
      })
      const captured = {
        ...initialRegistry,
        physicalSchema: physical,
        physicalChecksum: physicalChecksum(physical),
        metadata,
        effectiveSchema: composeSchema(physical, metadata),
      }
      registry = JSON.stringify(captured)
      const changedMetadata = normalizeMetadata({
        tables: [{ ...metadata.tables[0], enabled: false }],
      })
      onGeneration = () => {
        registry = JSON.stringify({
          ...captured,
          version: 2,
          metadata: changedMetadata,
          effectiveSchema: composeSchema(physical, changedMetadata),
        })
      }
      failures = [{ code: '42703' }]
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 2)
      assert.equal(executions.length, 2)
      assert.equal(writes.length, 0)
      for (const request of requests) {
        const user = request.prompt.find(message => message.role === 'user')
        assert.ok(user?.role === 'user')
        const text = user.content.find(part => part.type === 'text')
        assert.ok(text?.type === 'text')
        const context = JSON.parse(text.text)
        assert.deepEqual(
          JSON.parse(context.databaseSchema),
          captured.effectiveSchema
        )
        assert.equal(text.text.includes('PRIVATE_HIDDEN_COLUMN'), false)
        assert.equal('metadata' in context, false)
      }
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 3)
      const user = requests[2].prompt.find(message => message.role === 'user')
      assert.ok(user?.role === 'user')
      const text = user.content.find(part => part.type === 'text')
      assert.ok(text?.type === 'text')
      assert.deepEqual(JSON.parse(JSON.parse(text.text).databaseSchema), {
        schema: [],
        relations: [],
      })
      assert.equal(JSON.parse(String(writes[0][1])).schemaVersion, 2)
    }
  )

  await t.test(
    'generation, correction and late publication retain the captured identity',
    async () => {
      reset()
      onGeneration = () => {
        registry = JSON.stringify({
          ...initialRegistry,
          version: 2,
        })
      }
      failures = [{ code: '42703' }]
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 2)
      assert.equal(writes.length, 0)
      assert.equal(executions.length, 2)
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 3)
      assert.equal(JSON.parse(String(writes[0][1])).schemaVersion, 2)
    }
  )

  await t.test(
    'reuses a corrected temporal plan and validates correction bindings',
    async () => {
      const params = {
        question: 'Q',
        timeRange: { from: '2026-01-01', to: '2026-02-01' },
      }
      const temporalPlan = {
        ...plan,
        timeRangeApplied: true,
        query: 'SELECT $1::date AS value WHERE CURRENT_DATE <= $2::date',
        params: [params.timeRange.from, params.timeRange.to],
      }
      for (const valid of [true, false]) {
        reset()
        const corrected = {
          ...temporalPlan,
          query:
            'SELECT $1::date AS value WHERE CURRENT_DATE BETWEEN $1 AND $2',
          params: valid ? temporalPlan.params : ['wrong', 'wrong'],
        }
        generated = [temporalPlan, corrected].map(plan => ({
          result: { status: 'plan', plan },
        }))
        failures = [{ code: '42703' }]
        if (!valid) {
          await assert.rejects(getDbaiAnswer(params, log), {
            code: 'unsafe_query',
          })
          assert.equal(executions.length, 1)
          assert.equal(writes.length, 0)
          continue
        }
        await getDbaiAnswer(params, log)
        const hit = await getDbaiAnswer(
          { ...params, timeRange: { ...params.timeRange, to: '2026-03-01' } },
          log
        )
        assert.equal(requests.length, 2)
        assert.equal(hit.generated_sql, corrected.query)
        assert.deepEqual(executions[2].params, ['2026-01-01', '2026-03-01'])
      }
    }
  )

  await t.test(
    'legacy entry is a miss and is replaced after success',
    async () => {
      reset()
      await getDbaiAnswer({ question: 'Q' }, log)
      cache.set(
        reads[0],
        JSON.stringify({ query: plan.query, params: { param: plan.params } })
      )
      await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(requests.length, 2)
      assert.equal(JSON.parse(cache.get(reads[0]) ?? '').type, 'timeseries')
    }
  )

  await t.test(
    'corrects once using sanitized context and caches the executed plan',
    async () => {
      reset()
      const corrected = {
        ...plan,
        query: 'SELECT $1::text AS value',
        params: ['fixed'],
      }
      generated = [
        { result: { status: 'plan', plan } },
        { result: { status: 'plan', plan: corrected } },
      ]
      failures = [
        {
          code: '42703',
          message: 'PRIVATE_ERROR',
          detail: 'PRIVATE_DETAIL',
          hint: 'PRIVATE_HINT',
        },
      ]
      const response = await getDbaiAnswer({ question: 'Q' }, log)
      assert.equal(response.generated_sql, corrected.query)
      assert.deepEqual(response.sql_params.param, corrected.params)
      assert.equal(executions.length, 2)
      assert.equal(requests.length, 2)
      assert.equal(writes.length, 1)
      assert.equal(JSON.parse(String(writes[0][1])).query, corrected.query)
      const context = JSON.stringify(requests)
      for (const secret of [
        'PRIVATE_ERROR',
        'PRIVATE_DETAIL',
        'PRIVATE_HINT',
        'PRIVATE_DATABASE_VALUE',
      ]) {
        assert.equal(context.includes(secret), false)
        assert.equal(JSON.stringify(logs).includes(secret), false)
      }
      assert.ok(context.includes('Unknown column reference'))
    }
  )

  await t.test(
    'never corrects security, infrastructure, timeout or unknown errors',
    async () => {
      for (const [code, expected] of [
        ['42501', 'unsafe_query'],
        ['25006', 'unsafe_query'],
        ['08006', 'infrastructure_failed'],
        ['28P01', 'infrastructure_failed'],
        ['57014', 'infrastructure_failed'],
        ['57P01', 'infrastructure_failed'],
        ['UNKNOWN', 'sql_execution_failed'],
      ]) {
        reset()
        failures = [{ code, message: 'PRIVATE_ERROR' }]
        await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
          code: expected,
        })
        assert.equal(requests.length, 1)
        assert.equal(executions.length, 1)
        assert.equal(writes.length, 0)
        assert.equal(JSON.stringify(logs).includes('PRIVATE_ERROR'), false)
      }
    }
  )

  await t.test(
    'a failed cache hit never invokes the model or regenerates',
    async () => {
      reset()
      await getDbaiAnswer({ question: 'Q' }, log)
      failures = [{ code: '42703' }]
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'sql_execution_failed',
      })
      assert.equal(requests.length, 1)
      assert.equal(writes.length, 1)
    }
  )

  await t.test(
    'stops after a second SQL failure or invalid correction',
    async () => {
      reset()
      failures = [{ code: '42703' }, { code: '42703' }]
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'sql_execution_failed',
      })
      assert.equal(executions.length, 2)
      assert.equal(requests.length, 2)
      assert.equal(writes.length, 0)
      reset()
      failures = [{ code: '42703' }]
      generated = [
        { result: { status: 'plan', plan } },
        { result: { status: 'plan', plan: { ...plan, params: [{}] } } },
      ]
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'generation_failed',
      })
      assert.equal(executions.length, 1)
      assert.equal(requests.length, 2)
      assert.equal(writes.length, 0)
    }
  )

  await t.test(
    'rejects unsafe generated and cached plans before opening a transaction',
    async () => {
      reset()
      generated = [
        {
          result: {
            status: 'plan',
            plan: { ...plan, query: 'DELETE FROM anything' },
          },
        },
      ]
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'unsafe_query',
      })
      assert.equal(transactions.length, 0)
      assert.equal(writes.length, 0)
      cache.set(
        reads[0],
        JSON.stringify({
          query: 'SELECT $2',
          params: { param: ['a'] },
          type: 'table',
          timeRangeApplied: false,
          schemaVersion: initialRegistry.version,
          registryCreatedAt: initialRegistry.createdAt,
        })
      )
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'unsafe_query',
      })
      assert.equal(requests.length, 1)
    }
  )

  await t.test(
    'empty result is success; formatting failures never write cache',
    async () => {
      reset()
      rows = []
      const empty = await getDbaiAnswer({ question: 'Q' }, log)
      assert.deepEqual(empty.grafana_result[0].rows, [])
      assert.equal(requests.length, 1)
      assert.equal(writes.length, 1)
      reset()
      // A circular non-scalar cannot be formatted as JSON text.
      const circular: unknown[] = []
      circular.push(circular)
      rows = [[circular]]
      oid = 3802
      await assert.rejects(getDbaiAnswer({ question: 'Q' }, log), {
        code: 'sql_execution_failed',
      })
      assert.equal(writes.length, 0)
    }
  )
  await t.test(
    'route serializes the approved success/error contracts without listening',
    async () => {
      const { fastify } = await import('fastify')
      const { serializerCompiler, validatorCompiler } = await import(
        'fastify-type-provider-zod'
      )
      const { getDbaiAnswerRoute } = await import(
        '../routes/get-dbai-answer-route'
      )
      const app = fastify()
      app.setSerializerCompiler(serializerCompiler)
      app.setValidatorCompiler(validatorCompiler)
      app.register(getDbaiAnswerRoute)
      try {
        reset()
        const success = await app.inject({
          method: 'POST',
          url: '/chat/dbai',
          payload: { question: 'Q' },
        })
        assert.equal(success.statusCode, 200)
        assert.equal(success.json().generated_sql, plan.query)
        assert.deepEqual(success.json().sql_params, { param: plan.params })
        reset()
        const unappliedRange = await app.inject({
          method: 'POST',
          url: '/chat/dbai',
          payload: {
            question: 'Quantas inscrições existem na tabela subscriptions?',
            timeRange: {
              from: '1900-01-01T00:00:00Z',
              to: '1901-01-01T00:00:00Z',
            },
          },
        })
        assert.equal(unappliedRange.statusCode, 422)
        assert.deepEqual(unappliedRange.json(), {
          error: 'insufficient_information',
        })
        assert.equal(executions.length, 0)
        assert.equal(writes.length, 0)
        for (const status of [
          'unrelated_question',
          'insufficient_information',
        ]) {
          reset()
          generated = [{ result: { status } }]
          const response = await app.inject({
            method: 'POST',
            url: '/chat/dbai',
            payload: { question: 'Q' },
          })
          assert.equal(response.statusCode, 422)
          assert.deepEqual(response.json(), { error: status })
        }
        for (const [code, statusCode, category] of [
          ['42501', 400, 'unsafe_query'],
          ['UNKNOWN', 500, 'sql_execution_failed'],
          ['08006', 503, 'infrastructure_failed'],
        ] as const) {
          reset()
          failures = [{ code, message: 'PRIVATE_ERROR' }]
          const response = await app.inject({
            method: 'POST',
            url: '/chat/dbai',
            payload: { question: 'Q' },
          })
          assert.equal(response.statusCode, statusCode)
          assert.deepEqual(response.json(), { error: category })
        }
        reset()
        generated = [{}]
        const invalidGeneration = await app.inject({
          method: 'POST',
          url: '/chat/dbai',
          payload: { question: 'Q' },
        })
        assert.equal(invalidGeneration.statusCode, 500)
        assert.deepEqual(invalidGeneration.json(), {
          error: 'generation_failed',
        })
        const badRequest = await app.inject({
          method: 'POST',
          url: '/chat/dbai',
          payload: {},
        })
        assert.equal(badRequest.statusCode, 400)
      } finally {
        await app.close()
      }
    }
  )
})
