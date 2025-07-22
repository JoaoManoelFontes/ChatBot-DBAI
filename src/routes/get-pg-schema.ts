import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { getDatabaseSchemaWithRelations } from '../utils/get-json-db-schema'

export const getPostgresSchema: FastifyPluginAsyncZod = async app => {
  app.get(
    '/pg/schema',
    {
      schema: {
        summary: 'Get the pg database schema',
        tags: ['Schema'],
        response: {
          200: z.any(),
        },
      },
    },
    async (request, __) => {
      const response = await getDatabaseSchemaWithRelations()

      return response
    }
  )
}
