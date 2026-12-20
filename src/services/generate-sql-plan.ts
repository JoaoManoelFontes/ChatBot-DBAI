import { APICallError, RetryError, generateObject } from 'ai'
import { z } from 'zod'
import { openai } from '../ai/model'
import { SYSTEM_PROMPT } from '../properties/dbai-properties'
import type { TimeRange } from '../types/timeRange'
import { DbaiError, databaseCode } from './dbai-error'

export const sqlParamSchema = z.union([
  z.string(),
  z
    .number()
    .finite()
    .refine(value => !Number.isInteger(value) || Number.isSafeInteger(value)),
  z.boolean(),
  z.null(),
])

export const sqlPlanSchema = z
  .object({
    query: z.string().trim().min(1),
    params: z.array(sqlParamSchema),
    type: z.enum(['table', 'timeseries']),
    timeRangeApplied: z.boolean(),
  })
  .strict()

export type SqlPlan = z.infer<typeof sqlPlanSchema>

// A nested union keeps the root an object for OpenAI strict JSON schemas.
export const generationSchema = z
  .object({
    result: z.union([
      z.object({ status: z.literal('plan'), plan: sqlPlanSchema }).strict(),
      z.object({ status: z.literal('unrelated_question') }).strict(),
      z.object({ status: z.literal('insufficient_information') }).strict(),
    ]),
  })
  .strict()

export async function generateSqlPlan(
  question: string,
  databaseSchema: string,
  timeRange?: TimeRange,
  correction?: { plan: SqlPlan; category: string }
): Promise<SqlPlan> {
  try {
    const { object } = await generateObject({
      model: openai,
      mode: 'json',
      schema: generationSchema,
      system: SYSTEM_PROMPT,
      prompt: JSON.stringify({
        question,
        timeRange,
        databaseSchema,
        ...(correction && {
          correction,
          instruction:
            'Correct the previous plan while preserving the question intent.',
        }),
      }),
    })
    const { result } = generationSchema.parse(object)
    if (result.status !== 'plan') throw new DbaiError(result.status)
    return result.plan
  } catch (error) {
    if (error instanceof DbaiError) throw error
    const failure = RetryError.isInstance(error) ? error.lastError : error
    if (
      (APICallError.isInstance(failure) &&
        (failure.statusCode === undefined ||
          failure.statusCode === 401 ||
          failure.statusCode === 403 ||
          failure.statusCode === 429 ||
          failure.statusCode >= 500)) ||
      ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT'].includes(
        databaseCode(failure) ?? ''
      )
    )
      throw new DbaiError('infrastructure_failed', { cause: failure })
    throw new DbaiError('generation_failed', { cause: error })
  }
}
