import crypto from 'node:crypto'
import Redis from 'ioredis'
import { env } from '../../env'
import type { SqlPlan } from '../../services/generate-sql-plan'
import type { TimeRange } from '../../types/timeRange'
import type { SchemaIdentity } from '../../utils/normalize-schema'

export const redis = new Redis(env.REDIS_URL, {
  connectTimeout: 3000,
  commandTimeout: 5000,
  maxRetriesPerRequest: 1,
})
redis.on('error', () => {
  console.error(
    JSON.stringify({
      stage: 'redis_connection',
      category: 'infrastructure_failed',
    })
  )
})

function getQuestionKey(question: string, identity: SchemaIdentity): string {
  const normalized = question.trim().toLowerCase()
  const hash = crypto.createHash('sha256').update(normalized).digest('hex')
  return `grafana_question_cache:${identity.createdAt}:v${identity.version}:${hash}`
}

export async function getQueryByQuestion(
  question: string,
  identity: SchemaIdentity
) {
  const key = getQuestionKey(question, identity)
  const cached = await redis.get(key)

  if (cached) {
    const entry: unknown = JSON.parse(cached)
    if (
      !entry ||
      typeof entry !== 'object' ||
      !('type' in entry) ||
      (entry.type !== 'table' && entry.type !== 'timeseries') ||
      !('query' in entry) ||
      typeof entry.query !== 'string' ||
      !('params' in entry) ||
      !entry.params ||
      typeof entry.params !== 'object' ||
      !('param' in entry.params) ||
      !Array.isArray(entry.params.param) ||
      !('schemaVersion' in entry) ||
      entry.schemaVersion !== identity.version ||
      !('registryCreatedAt' in entry) ||
      entry.registryCreatedAt !== identity.createdAt
    )
      return null
    await redis.expire(key, 3600)
    return entry
  }

  return null
}

export async function storeQueryForQuestion(
  question: string,
  query: string,
  params: { param: SqlPlan['params'] },
  type: SqlPlan['type'],
  identity: SchemaIdentity,
  timeRange?: TimeRange
) {
  const key = getQuestionKey(question, identity)
  const value = JSON.stringify({
    query,
    params,
    type,
    timeRange,
    schemaVersion: identity.version,
    registryCreatedAt: identity.createdAt,
  })
  await redis.set(key, value, 'EX', 3600) // TTL de 1h
}
