import crypto from 'node:crypto'
import Redis from 'ioredis'
import { env } from '../../env'
import type { SqlPlan } from '../../services/generate-sql-plan'
import type { TimeRange } from '../../types/timeRange'
import type { SchemaIdentity } from '../../utils/normalize-schema'
import { registryKey } from './schema-registry'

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

const cacheEffectScript = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, doc = pcall(cjson.decode, raw)
if not ok or type(doc) ~= 'table' then return 0 end
if doc.createdAt ~= ARGV[1] or type(doc.version) ~= 'number'
  or tostring(doc.version) ~= ARGV[2] then return 0 end
if type(doc.physicalSchema) ~= 'table' or type(doc.metadata) ~= 'table'
  or type(doc.effectiveSchema) ~= 'table'
  or type(doc.invalidMetadata) ~= 'table'
  or type(doc.physicalChecksum) ~= 'string' then return 0 end
if type(doc.physicalSchema.schema) ~= 'table'
  or type(doc.physicalSchema.relations) ~= 'table'
  or type(doc.effectiveSchema.schema) ~= 'table'
  or type(doc.effectiveSchema.relations) ~= 'table'
  or type(doc.metadata.tables) ~= 'table' or doc.version < 1
  or doc.version > 9007199254740991 or doc.version % 1 ~= 0
  or #doc.physicalChecksum ~= 64
  or not string.match(doc.physicalChecksum, '^[a-f0-9]+$') then return 0 end
if ARGV[3] == 'publish' then
  return redis.call('SET', KEYS[2], ARGV[4], 'EX', 3600)
end
return redis.call('EXPIRE', KEYS[2], 3600)
`

export async function getQueryByQuestion(
  question: string,
  identity: SchemaIdentity
) {
  const key = getQuestionKey(question, identity)
  const cached = await redis.get(key)

  const entry = parseQuestionCache(cached, identity)
  if (entry) {
    // Cache effects are best effort; an obtained snapshot remains usable.
    await redis
      .eval(
        cacheEffectScript,
        2,
        registryKey,
        key,
        identity.createdAt,
        identity.version.toString(),
        'renew',
        ''
      )
      .catch(() => undefined)
    return entry
  }

  return null
}

interface CachedQuestionPlan extends Record<string, unknown> {
  query: string
  params: { param: unknown[] }
  type: SqlPlan['type']
  timeRangeApplied: boolean
  schemaVersion: number
  registryCreatedAt: string
}

export function parseQuestionCache(
  cached: string | null,
  identity: SchemaIdentity
): CachedQuestionPlan | null {
  if (!cached) return null
  let entry: unknown
  try {
    entry = JSON.parse(cached)
  } catch {
    return null
  }
  if (
    !entry ||
    typeof entry !== 'object' ||
    !('type' in entry) ||
    !('timeRangeApplied' in entry) ||
    typeof entry.timeRangeApplied !== 'boolean' ||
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
  return entry as CachedQuestionPlan
}

export async function storeQueryForQuestion(
  question: string,
  query: string,
  params: { param: SqlPlan['params'] },
  type: SqlPlan['type'],
  identity: SchemaIdentity,
  timeRangeApplied: boolean,
  timeRange?: TimeRange,
  originalQuestion: string = question
) {
  const key = getQuestionKey(question, identity)
  const value = JSON.stringify({
    question: originalQuestion,
    query,
    params,
    type,
    timeRangeApplied,
    timeRange,
    schemaVersion: identity.version,
    registryCreatedAt: identity.createdAt,
  })
  await redis.eval(
    cacheEffectScript,
    2,
    registryKey,
    key,
    identity.createdAt,
    identity.version.toString(),
    'publish',
    value
  )
}
