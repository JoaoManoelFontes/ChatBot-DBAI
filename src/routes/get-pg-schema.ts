import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSchemaRegistry } from '../db/redis/schema-registry'

export const getPostgresSchema: FastifyPluginAsyncZod = async app => {
  app.get(
    '/pg/schema',
    {
      schema: {
        summary: 'Get the pg database schema',
        tags: ['Schema'],
        response: {
          200: z.any(),
          503: z.object({ error: z.literal('infrastructure_failed') }),
        },
      },
    },
    async (_request, reply) => {
      try {
        return (await requireSchemaRegistry()).physicalSchema
      } catch {
        return reply.code(503).send({ error: 'infrastructure_failed' })
      }
    }
  )
}
