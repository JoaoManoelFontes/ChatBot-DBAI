import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { z } from 'zod'
import { requireSchemaRegistry } from '../db/redis/schema-registry'
import {
  SchemaManagementError,
  replaceSchemaMetadata,
  synchronizeSchema,
} from '../services/schema-management-service'
import { metadataWriteSchema, registrySchema } from '../utils/normalize-schema'

const errorSchema = z.object({ error: z.string() })
const errors = { 409: errorSchema, 422: errorSchema, 503: errorSchema }

export const schemaManagementRoute: FastifyPluginAsyncZod = async app => {
  app.setErrorHandler((error, request, reply) => {
    if (
      error.validation ||
      error.statusCode === 400 ||
      error.statusCode === 415
    ) {
      return reply.code(400).send({ error: 'invalid_request' })
    }
    const status =
      error instanceof SchemaManagementError ? error.statusCode : 503
    request.log.error(
      { stage: 'schema_management', status },
      'Schema operation failed'
    )
    return reply.code(status).send({
      error:
        error instanceof SchemaManagementError
          ? error.message
          : 'infrastructure_failed',
    })
  })

  app.get(
    '/schema',
    {
      schema: {
        tags: ['Schema'],
        response: { 200: registrySchema, ...errors },
      },
    },
    async () => requireSchemaRegistry()
  )

  app.get(
    '/schema/metadata',
    {
      schema: {
        tags: ['Schema'],
        response: {
          200: registrySchema.innerType().pick({
            metadata: true,
            invalidMetadata: true,
            version: true,
            revision: true,
          }),
          ...errors,
        },
      },
    },
    async () => {
      const { metadata, invalidMetadata, version, revision } =
        await requireSchemaRegistry()
      return { metadata, invalidMetadata, version, revision }
    }
  )

  app.put(
    '/schema/metadata',
    {
      schema: {
        tags: ['Schema'],
        body: z
          .object({
            expectedRevision: z.number().int().positive().safe(),
            metadata: metadataWriteSchema,
          })
          .strict(),
        response: { 200: registrySchema, 400: errorSchema, ...errors },
      },
    },
    async request =>
      replaceSchemaMetadata(
        request.body.expectedRevision,
        request.body.metadata
      )
  )

  app.post(
    '/schema/sync',
    {
      schema: {
        tags: ['Schema'],
        response: {
          200: z.object({ changed: z.boolean(), registry: registrySchema }),
          400: errorSchema,
          ...errors,
        },
      },
    },
    async request => {
      if (request.body !== undefined)
        throw Object.assign(new Error('invalid_request'), { statusCode: 400 })
      return synchronizeSchema('manual', request.log)
    }
  )
}
