import assert from 'node:assert/strict'
import { afterEach, mock, test } from 'node:test'
import { APICallError, RetryError } from 'ai'
import { openai } from '../ai/model'
import { generateSqlPlan, generationSchema } from './generate-sql-plan'

afterEach(() => mock.restoreAll())
const plan = { query: 'SELECT $1', params: ['example'], type: 'table' }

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
