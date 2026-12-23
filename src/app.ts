import { fastifyCors } from '@fastify/cors'
import { fastifySwagger } from '@fastify/swagger'
import { fastifySwaggerUi } from '@fastify/swagger-ui'
import { fastify } from 'fastify'
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod'
import { pg } from './db/pg/pg-client'
import { redis } from './db/redis/redis-client'
import { env } from './env'
import { getDbaiAnswerRoute } from './routes/get-dbai-answer-route'
import { getPostgresSchema } from './routes/get-pg-schema'
import { questionManagementRoute } from './routes/question-management-route'
import { schemaManagementRoute } from './routes/schema-management-route'
import { startSchemaSynchronization } from './services/schema-management-service'

const app = fastify({
  logger: true,
  disableRequestLogging: true,
  maxParamLength: 512,
})

app.setSerializerCompiler(serializerCompiler)
app.setValidatorCompiler(validatorCompiler)
app.register(fastifyCors)

app.register(fastifySwagger, {
  openapi: {
    info: {
      title: 'ChatBot DBAI',
      version: '0.1',
    },
  },
  transform: jsonSchemaTransform,
})

app.register(fastifySwaggerUi, {
  routePrefix: '/docs',
})

app.register(getDbaiAnswerRoute)

app.register(getPostgresSchema)
app.register(schemaManagementRoute)
app.register(questionManagementRoute)

let stopSchemaSynchronization = () => {}
app.addHook('onReady', async () => {
  stopSchemaSynchronization = await startSchemaSynchronization(
    env.SCHEMA_SYNC_INTERVAL_SECONDS,
    app.log
  )
})
app.addHook('onClose', async () => {
  stopSchemaSynchronization()
  redis.disconnect()
  await pg.end({ timeout: 5 })
})

app.listen({ port: env.PORT }).then(() => {
  console.log('HTTP server running!')
})
