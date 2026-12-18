import {
  type SchemaRegistry,
  registrySchema,
} from '../../utils/normalize-schema'
import { redis } from './redis-client'

export const registryKey = 'dbai:schema:registry'

export async function readSchemaRegistry() {
  const value = await redis.get(registryKey)
  return value === null ? null : registrySchema.parse(JSON.parse(value))
}

export async function requireSchemaRegistry() {
  const registry = await readSchemaRegistry()
  if (!registry) throw new Error('Schema registry unavailable')
  return registry
}

const publishScript = `
local current = redis.call('GET', KEYS[1])
if current then
  local doc = cjson.decode(current)
  if tostring(doc.revision) ~= ARGV[1] or doc.createdAt ~= ARGV[2] then return 0 end
elseif ARGV[1] ~= '' then
  return 0
end
redis.call('SET', KEYS[1], ARGV[3])
return 1
`

export async function publishSchemaRegistry(
  previous: SchemaRegistry | null,
  candidate: SchemaRegistry
) {
  const document = registrySchema.parse(candidate)
  try {
    return (
      (await redis.eval(
        publishScript,
        1,
        registryKey,
        previous?.revision.toString() ?? '',
        previous?.createdAt ?? '',
        JSON.stringify(document)
      )) === 1
    )
  } catch (error) {
    // A lost acknowledgement can follow a commit; never restore the old document.
    const observed = await readSchemaRegistry().catch(() => null)
    throw new Error(
      observed
        ? 'Schema write unconfirmed; read registry before retrying'
        : 'Schema write unconfirmed; registry unavailable',
      { cause: error }
    )
  }
}
