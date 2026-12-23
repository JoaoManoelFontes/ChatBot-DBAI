import { z } from 'zod'
import {
  deleteQuestionKeys,
  questionKeyIdentity,
  readQuestionBatch,
  scanQuestions,
} from '../db/redis/question-cache-management'
import { requireSchemaRegistry } from '../db/redis/schema-registry'
import type { SchemaIdentity } from '../utils/normalize-schema'

export class QuestionManagementError extends Error {
  constructor(
    public readonly statusCode: 400 | 409,
    message: 'invalid_request' | 'schema_changed'
  ) {
    super(message)
  }
}

const cursorSchema = z
  .object({
    position: z
      .string()
      .regex(/^(0|[1-9]\d{0,19})$/)
      .refine(value => BigInt(value) <= 18446744073709551615n),
    createdAt: z.string().datetime(),
    version: z.number().int().positive().safe(),
    search: z.string(),
  })
  .strict()

function decode(value: string) {
  const decoded = Buffer.from(value, 'base64url')
  if (!value || decoded.toString('base64url') !== value)
    throw new QuestionManagementError(400, 'invalid_request')
  return decoded.toString('utf8')
}

function sameIdentity(a: SchemaIdentity, b: SchemaIdentity) {
  return a.createdAt === b.createdAt && a.version === b.version
}

export async function listQuestions({
  cursor,
  limit = 50,
  search = '',
}: { cursor?: string; limit?: number; search?: string } = {}) {
  let previous: z.infer<typeof cursorSchema> | undefined
  if (cursor !== undefined) {
    try {
      previous = cursorSchema.parse(JSON.parse(decode(cursor)))
    } catch {
      throw new QuestionManagementError(400, 'invalid_request')
    }
    if (previous.search !== search)
      throw new QuestionManagementError(400, 'invalid_request')
  }
  const registry = await requireSchemaRegistry()
  const identity = { createdAt: registry.createdAt, version: registry.version }
  if (previous && !sameIdentity(previous, identity))
    throw new QuestionManagementError(409, 'schema_changed')
  let position = previous?.position ?? '0'
  const questions: Awaited<ReturnType<typeof readQuestionBatch>> = []
  do {
    const [next, keys] = await scanQuestions(position, limit, identity)
    const entries = await readQuestionBatch(keys, identity)
    questions.push(
      ...entries.filter(entry =>
        entry.question.toLowerCase().includes(search.toLowerCase())
      )
    )
    position = next
  } while (position !== '0' && questions.length < limit)
  const current = await requireSchemaRegistry()
  if (!sameIdentity(identity, current))
    throw new QuestionManagementError(409, 'schema_changed')
  return {
    questions,
    nextCursor:
      position === '0'
        ? null
        : Buffer.from(
            JSON.stringify({
              position,
              ...identity,
              search,
            })
          ).toString('base64url'),
  }
}

export async function invalidateQuestion(id: string) {
  const key = decode(id)
  if (!questionKeyIdentity(key))
    throw new QuestionManagementError(400, 'invalid_request')
  await deleteQuestionKeys([key])
}

export async function invalidateQuestions() {
  let position = '0'
  do {
    const [next, keys] = await scanQuestions(position, 100)
    await deleteQuestionKeys(keys)
    position = next
  } while (position !== '0')
}
