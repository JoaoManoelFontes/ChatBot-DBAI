import { z } from 'zod'

const envSchema = z.object({
  // Server
  PORT: z.coerce.number().default(3333),

  // Database
  DATABASE_URL: z.string(),

  // Redis
  REDIS_URL: z.string().url(),
  SCHEMA_SYNC_INTERVAL_SECONDS: z.coerce
    .number()
    .int()
    .nonnegative()
    .default(0),

  // OPENAI
  OPENAI_API_KEY: z.string(),
})

export const env = envSchema.parse(process.env)
