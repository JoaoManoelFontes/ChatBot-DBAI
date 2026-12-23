import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import {
  QuestionManagementError,
  invalidateQuestion,
  invalidateQuestions,
  listQuestions,
} from '../services/question-management-service'

const errorSchema = z.object({ error: z.string() })
const errors = { 400: errorSchema, 503: errorSchema }

export const questionManagementRoute: FastifyPluginAsyncZod = async app => {
  app.setErrorHandler((error, request, reply) => {
    if (
      error.validation ||
      error.statusCode === 400 ||
      error.statusCode === 415
    )
      return reply.code(400).send({ error: 'invalid_request' })
    const status =
      error instanceof QuestionManagementError ? error.statusCode : 503
    request.log.error(
      {
        stage: 'question_management',
        category: status === 409 ? 'schema_changed' : 'infrastructure_failed',
        status,
      },
      'Question operation failed'
    )
    return reply.code(status).send({
      error:
        error instanceof QuestionManagementError
          ? error.message
          : 'infrastructure_failed',
    })
  })

  app.get(
    '/questions',
    {
      schema: {
        tags: ['Questions'],
        querystring: z
          .object({
            cursor: z.string().optional(),
            limit: z.coerce.number().int().min(1).max(100).default(50),
            search: z.string().optional(),
          })
          .strict(),
        response: {
          200: z.object({
            questions: z.array(
              z.object({
                id: z.string(),
                question: z.string(),
                query: z.string(),
                type: z.enum(['table', 'timeseries']),
                schemaVersion: z.number().int().positive().safe(),
                ttl: z.number().int().nonnegative(),
              })
            ),
            nextCursor: z.string().nullable(),
          }),
          409: errorSchema,
          ...errors,
        },
      },
    },
    async request => listQuestions(request.query)
  )

  app.delete(
    '/questions/:id',
    {
      schema: {
        tags: ['Questions'],
        params: z.object({ id: z.string().min(1) }),
        response: { 204: z.null(), ...errors },
      },
    },
    async (request, reply) => {
      await invalidateQuestion(request.params.id)
      return reply.code(204).send()
    }
  )

  app.delete(
    '/questions',
    {
      schema: {
        tags: ['Questions'],
        response: { 204: z.null(), ...errors },
      },
    },
    async (_request, reply) => {
      await invalidateQuestions()
      return reply.code(204).send()
    }
  )
}
