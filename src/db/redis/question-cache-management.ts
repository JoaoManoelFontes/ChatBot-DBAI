import type { SchemaIdentity } from '../../utils/normalize-schema'
import { parseQuestionCache, redis } from './redis-client'

export const questionPrefix = 'grafana_question_cache:'

export function questionKeyIdentity(key: string): SchemaIdentity | null {
  const match = key.match(
    /^grafana_question_cache:(.+):v([1-9]\d*):[a-f0-9]{64}$/
  )
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null
  // Registry creation timestamps are ISO dates, never arbitrary Redis patterns.
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(match[1])) return null
  return { createdAt: match[1], version: Number(match[2]) }
}

export async function scanQuestions(
  cursor: string,
  count: number,
  identity?: SchemaIdentity
) {
  const prefix = identity
    ? `${questionPrefix}${identity.createdAt}:v${identity.version}:`
    : questionPrefix
  const pattern = `${prefix.replace(/[\\*?\[\]]/g, '\\$&')}*`
  return redis.scan(cursor, 'MATCH', pattern, 'COUNT', count)
}

export async function readQuestionBatch(
  keys: string[],
  identity: SchemaIdentity
) {
  if (!keys.length) return []
  const pipeline = redis.pipeline()
  for (const key of keys) pipeline.get(key).ttl(key)
  const results = await pipeline.exec()
  if (!results) throw new Error('Question batch unavailable')
  return keys.flatMap((key, index) => {
    const value = results[index * 2]
    const ttl = results[index * 2 + 1]
    if (!value || !ttl) throw new Error('Question batch incomplete')
    if (value[0]) throw value[0]
    if (ttl[0]) throw ttl[0]
    const keyIdentity = questionKeyIdentity(key)
    const entry = parseQuestionCache(
      typeof value[1] === 'string' ? value[1] : null,
      identity
    )
    if (
      !keyIdentity ||
      keyIdentity.createdAt !== identity.createdAt ||
      keyIdentity.version !== identity.version ||
      !entry ||
      !('question' in entry) ||
      typeof entry.question !== 'string' ||
      typeof ttl[1] !== 'number' ||
      ttl[1] < 0
    )
      return []
    return [
      {
        id: Buffer.from(key).toString('base64url'),
        question: entry.question,
        query: entry.query,
        type: entry.type,
        schemaVersion: identity.version,
        ttl: ttl[1],
      },
    ]
  })
}

export async function deleteQuestionKeys(keys: string[]) {
  for (let offset = 0; offset < keys.length; offset += 100) {
    await redis.del(...keys.slice(offset, offset + 100))
  }
}
