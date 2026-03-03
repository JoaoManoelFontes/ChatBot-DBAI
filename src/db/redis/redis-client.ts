import crypto from 'node:crypto'
import Redis from 'ioredis'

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
    return JSON.parse(cached)
  }

  return null
}

export async function storeQueryForQuestion(
  question: string,
  query: string,
  // biome-ignore lint/suspicious/noExplicitAny: <explanation>
  params: any
) {
  console.log('Storing query for question:', question)

  const key = getQuestionKey(question)
  const value = JSON.stringify({ query, params })
  await redis.set(key, value, 'EX', 3600) // TTL de 1h
}
