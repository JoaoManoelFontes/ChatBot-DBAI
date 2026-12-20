import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { APICallError, RetryError } from 'ai'
import { openai } from '../ai/model'
import { generateSqlPlan, generationSchema } from './generate-sql-plan'

afterEach(() => mock.restoreAll())
const plan = {
  query: 'SELECT $1',
  params: ['example'],
  type: 'table',
  timeRangeApplied: false,
}

function output(value: unknown) {
  return {
    text: JSON.stringify(value),
    finishReason: 'stop' as const,
    usage: { promptTokens: 1, completionTokens: 1 },
    rawCall: { rawPrompt: '', rawSettings: {} },
  }
}

test('generates and validates structured plans without tools', async () => {
  const provider = mock.method(
    openai,
    'doGenerate',
    async (_request: Parameters<typeof openai.doGenerate>[0]) =>
      output({ result: { status: 'plan', plan } })
  )
  assert.deepEqual(await generateSqlPlan('question', 'schema'), plan)
  const request = provider.mock.calls[0].arguments[0]
  assert.ok(request)
  assert.equal(request.mode.type, 'object-json')
  assert.equal('tools' in request.mode, false)
})

test('distinguishes unrelated and insufficient outcomes without executable SQL', async () => {
  for (const status of ['unrelated_question', 'insufficient_information']) {
    const provider = mock.method(openai, 'doGenerate', async () =>
      output({ result: { status } })
    )
    await assert.rejects(generateSqlPlan('question', 'schema'), {
      code: status,
    })
    provider.mock.restore()
  }
})

test('rejects malformed plans and non-JSON generation without fallback', async () => {
  const { timeRangeApplied, ...legacy } = plan
  assert.equal(
    generationSchema.safeParse({ result: { status: 'plan', plan: legacy } })
      .success,
    false
  )
  assert.equal(
    generationSchema.safeParse({
      result: { status: 'plan', plan: { ...plan, query: '' } },
    }).success,
    false
  )
  mock.method(openai, 'doGenerate', async () => ({
    ...output(null),
    text: 'not JSON',
  }))
  await assert.rejects(generateSqlPlan('question', 'schema'), {
    code: 'generation_failed',
  })
})

test('generation and correction keep original questions, external interval and only supplied context', async () => {
  const contexts: unknown[] = []
  mock.method(
    openai,
    'doGenerate',
    async (request: Parameters<typeof openai.doGenerate>[0]) => {
      const user = request.prompt.find(message => message.role === 'user')
      assert.ok(user && user.role === 'user')
      const text = user.content.find(part => part.type === 'text')
      assert.ok(text && text.type === 'text')
      contexts.push(JSON.parse(text.text))
      return output({ result: { status: 'plan', plan } })
    }
  )
  const question = 'Use the explicitly requested visible date'
  const timeRange = { from: '2026-01-01', to: '2026-02-01' }
  for (const schema of [
    { schema: [{ name: 'no_dates', columns: [] }], relations: [] },
    {
      schema: [{ name: 'events', columns: [{ name: 'at', type: 'date' }] }],
      relations: [],
    },
    {
      schema: [
        {
          name: 'events',
          time_column: 'at',
          columns: [{ name: 'at', type: 'date' }],
        },
        { name: 'labels', columns: [] },
      ],
      relations: [],
    },
    {
      schema: [
        {
          name: 'events',
          columns: [
            { name: 'start', type: 'date' },
            { name: 'end', type: 'date' },
          ],
        },
      ],
      relations: [],
    },
  ]) {
    const databaseSchema = JSON.stringify(schema)
    await generateSqlPlan(question, databaseSchema, timeRange)
    const correction = {
      plan: { ...plan, type: 'table' as const },
      category: 'Unknown column reference',
    }
    await generateSqlPlan(question, databaseSchema, timeRange, correction)
    assert.deepEqual(contexts.at(-2), { question, databaseSchema, timeRange })
    assert.deepEqual(contexts.at(-1), {
      question,
      databaseSchema,
      timeRange,
      correction,
      instruction:
        'Correct the previous plan while preserving the question intent.',
    })
  }
})

test('classifies provider unavailability and exhausted transport retries as infrastructure', async () => {
  const unavailable = new APICallError({
    message: 'PRIVATE_PROVIDER_ERROR',
    url: 'https://example.invalid',
    requestBodyValues: {},
    statusCode: 503,
    isRetryable: false,
  })
  for (const error of [
    unavailable,
    new RetryError({
      message: 'PRIVATE_RETRY_ERROR',
      reason: 'maxRetriesExceeded',
      errors: [unavailable],
    }),
  ]) {
    const provider = mock.method(openai, 'doGenerate', async () => {
      throw error
    })
    await assert.rejects(generateSqlPlan('question', 'schema'), {
      code: 'infrastructure_failed',
    })
    provider.mock.restore()
  }
})
