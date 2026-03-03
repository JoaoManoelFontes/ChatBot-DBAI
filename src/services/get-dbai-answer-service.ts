import { generateText, tool } from 'ai'
import z from 'zod'
import { openai } from '../ai/model'
import { pg } from '../db/pg/pg-client'
import { storeQueryForQuestion } from '../db/redis/redis-client'
import { getQueryByQuestion } from '../db/redis/redis-client'
import { isSafeQuery } from '../db/utils/verify-ai-query'
import {
  SYSTEM_PROMPT,
  TOOL_DESCRIPTION_PROMPT,
  TOOL_PARAMETERS_DESCRIPTIONS,
} from '../properties/dbai-properties'
import type { TimeRange } from '../types/timeRange'
import { getDatabaseSchemaWithRelations } from '../utils/get-json-db-schema'
import { formatPgResultToGrafana } from '../utils/pg-to-grafana'

interface getDbaiAnswerParams {
  question: string
  timeRange?: TimeRange
}

export async function getDbaiAnswer({
  question,
  timeRange,
}: getDbaiAnswerParams) {
  const databaseSchema = JSON.stringify(await getDatabaseSchemaWithRelations())

  if (timeRange?.from && timeRange?.to) {
    question = `${question}.
      TimeRange:
        From: ${timeRange.from}
        To: ${timeRange.to}
    `
  }

  const cachedAnswer = await getQueryByQuestion(question)

  if (cachedAnswer) {
    if (!isSafeQuery(cachedAnswer.query)) {
      return JSON.stringify({ error: 'Unsafe query' })
    }

    try {
      const pgResult = await pg.unsafe(
        cachedAnswer.query,
        cachedAnswer.params.param
      )
      const grafanaResult = formatPgResultToGrafana(pgResult)
      return grafanaResult
    } catch (error) {
      return JSON.stringify({ error: error.message })
    }
  }

  const answer = await generateText({
    model: openai,
    prompt: question,
    tools: {
      postgres: tool({
        description: TOOL_DESCRIPTION_PROMPT(databaseSchema),
        parameters: z.object({
          query: z.string().describe(TOOL_PARAMETERS_DESCRIPTIONS().query),
          params: z
            .array(z.string())
            .optional()
            .describe(TOOL_PARAMETERS_DESCRIPTIONS().params),
        }),
        execute: async ({ query, params }) => {
          if (!isSafeQuery(query)) {
            return JSON.stringify({ error: 'Unsafe query' })
          }
          try {
            const result = await pg.unsafe(query, params)
            return result
          } catch (error) {
            return JSON.stringify({ error: error.message })
          }
        },
      }),
    },
    maxSteps: 3,
    system: SYSTEM_PROMPT,
  })

  const jsonAnswer = JSON.parse(answer.text)

  queueMicrotask(() => {
    storeQueryForQuestion(
      question,
      jsonAnswer.generated_sql,
      jsonAnswer.sql_params
    ).catch(err => console.error('Failed to store FAQ in cache:', err))
  })

  return jsonAnswer.grafana_result
}
