import crypto from 'node:crypto'
import Redis from 'ioredis'
import type { SqlPlan } from '../../services/generate-sql-plan'
import type { TimeRange } from '../../types/timeRange'

const redis = new Redis()

function getQuestionKey(question: string): string {
  const normalized = question.trim().toLowerCase()
  const hash = crypto.createHash('sha256').update(normalized).digest('hex')
  return `grafana_question_cache:${hash}`
}

export async function getQueryByQuestion(question: string) {
  const key = getQuestionKey(question)
  const cached = await redis.get(key)

  if (cached) {
    await redis.expire(key, 3600)
    const entry: unknown = JSON.parse(cached)
    if (!entry || typeof entry !== 'object' || !('type' in entry)) return null
    return entry
  }

  return null
}

export async function storeQueryForQuestion(
  question: string,
  query: string,
  params: { param: SqlPlan['params'] },
  type: SqlPlan['type'],
  timeRange?: TimeRange
) {
  const key = getQuestionKey(question)
  const value = JSON.stringify({ query, params, type, timeRange })
  await redis.set(key, value, 'EX', 3600) // TTL de 1h
}
