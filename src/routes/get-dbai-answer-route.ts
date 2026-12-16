import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { DbaiError, errorStatus } from '../services/dbai-error'
import { getDbaiAnswer } from '../services/get-dbai-answer-service'
import { answerSchema } from '../utils/pg-to-grafana'

const errorSchema = z.object({
  error: z.enum([
    'unrelated_question',
    'insufficient_information',
    'unsafe_query',
    'generation_failed',
    'sql_execution_failed',
    'infrastructure_failed',
  ]),
})

export const getDbaiAnswerRoute: FastifyPluginAsyncZod = async app => {
  app.post(
    '/chat/dbai',
    {
      schema: {
        summary: 'Send a question to DBAI',
        tags: ['DBAI'],
        body: z.object({
          question: z.string(),
          timeRange: z
            .object({
              from: z.string(),
              to: z.string(),
            })
            .optional(),
        }),
        response: {
          200: answerSchema,
          400: z.union([
            errorSchema,
            z.object({
              statusCode: z.literal(400),
              error: z.string(),
              message: z.string(),
            }),
          ]),
          422: errorSchema,
          500: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      try {
        return await getDbaiAnswer(
          {
            question: request.body.question,
            timeRange: {
              from: request.body.timeRange?.from,
              to: request.body.timeRange?.to,
            },
          },
          details => request.log.error(details, 'DBAI failure')
        )
      } catch (error) {
        if (!(error instanceof DbaiError)) throw error
        return reply.code(errorStatus[error.code]).send({ error: error.code })
      }
    }
  )
}
