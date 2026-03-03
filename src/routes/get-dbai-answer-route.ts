import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { getDbaiAnswer } from '../services/get-dbai-answer-service'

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
          200: z.any(),
        },
      },
    },
    async (request, __) => {
      const response = await getDbaiAnswer({
        question: request.body.question,
        timeRange: {
          from: request.body.timeRange?.from,
          to: request.body.timeRange?.to,
        },
      })

      return response
    }
  )
}
