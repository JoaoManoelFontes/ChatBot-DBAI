import {
  getQueryByQuestion,
  storeQueryForQuestion,
} from '../db/redis/redis-client'
import { requireSchemaRegistry } from '../db/redis/schema-registry'
import {
  correctableSqlErrors,
  executeSqlPlan,
} from '../db/utils/execute-sql-plan'
import { validateSqlPlan } from '../db/utils/verify-ai-query'
import type { TimeRange } from '../types/timeRange'
import { answerSchema, formatPgResultToGrafana } from '../utils/pg-to-grafana'
import { DbaiError, databaseCode, executionError } from './dbai-error'
import { type SqlPlan, generateSqlPlan } from './generate-sql-plan'

interface GetDbaiAnswerParams {
  question: string
  timeRange?: TimeRange
}

type FailureLog = (details: {
  stage: string
  category: string
  technicalCode?: string
}) => void

function bindTimeRange(
  input: SqlPlan,
  timeRange: TimeRange | undefined,
  previousRange: unknown
) {
  const plan = validateSqlPlan(input)
  if (!plan.timeRangeApplied) {
    if (timeRange?.from && timeRange.to) {
      throw new DbaiError('insufficient_information')
    }
    return plan
  }
  if (!timeRange?.from || !timeRange.to) throw new DbaiError('unsafe_query')
  const offset = plan.params.length - 2
  if (
    offset < 0 ||
    !previousRange ||
    typeof previousRange !== 'object' ||
    !('from' in previousRange) ||
    !('to' in previousRange) ||
    typeof previousRange.from !== 'string' ||
    typeof previousRange.to !== 'string' ||
    plan.params[offset] !== previousRange.from ||
    plan.params[offset + 1] !== previousRange.to
  ) {
    throw new DbaiError('unsafe_query')
  }
  return validateSqlPlan({
    ...plan,
    params: [...plan.params.slice(0, offset), timeRange.from, timeRange.to],
  })
}

export async function getDbaiAnswer(
  { question, timeRange }: GetDbaiAnswerParams,
  logFailure: FailureLog = details => console.error('DBAI failure', details)
) {
  let stage = 'schema'
  try {
    const registry = await requireSchemaRegistry()
    const identity = {
      createdAt: registry.createdAt,
      version: registry.version,
    }
    const databaseSchema = JSON.stringify(registry.effectiveSchema)
    const cacheQuestion =
      timeRange?.from && timeRange.to
        ? JSON.stringify([question.trim(), 'timeRange:v1'])
        : question
    stage = 'cache_read'
    const cached = await getQueryByQuestion(cacheQuestion, identity)
    stage = cached ? 'cache_validation' : 'generation'
    let plan = cached
      ? validateSqlPlan({
          query: 'query' in cached ? cached.query : undefined,
          params:
            'params' in cached &&
            cached.params &&
            typeof cached.params === 'object' &&
            'param' in cached.params
              ? cached.params.param
              : undefined,
          type: cached.type,
          timeRangeApplied: cached.timeRangeApplied,
        })
      : await generateSqlPlan(question, databaseSchema, timeRange)

    plan = bindTimeRange(
      plan,
      timeRange,
      cached
        ? 'timeRange' in cached
          ? cached.timeRange
          : undefined
        : timeRange
    )

    stage = 'execution'
    let result: Awaited<ReturnType<typeof executeSqlPlan>>
    try {
      result = await executeSqlPlan(plan)
    } catch (error) {
      const code = databaseCode(error)
      const category = code ? correctableSqlErrors[code] : undefined
      if (cached || !category) throw executionError(error)
      logFailure({ stage, category: 'correctable_sql', technicalCode: code })
      stage = 'correction_generation'
      plan = await generateSqlPlan(question, databaseSchema, timeRange, {
        plan,
        category,
      })
      plan = bindTimeRange(plan, timeRange, timeRange)
      stage = 'correction_execution'
      try {
        result = await executeSqlPlan(plan)
      } catch (error) {
        throw executionError(error)
      }
    }

    stage = 'formatting'
    const response = answerSchema.parse({
      grafana_result: [formatPgResultToGrafana(result, plan.type)],
      generated_sql: plan.query,
      sql_params: { param: plan.params },
    })
    if (!cached) {
      queueMicrotask(() => {
        storeQueryForQuestion(
          cacheQuestion,
          plan.query,
          { param: plan.params },
          plan.type,
          identity,
          plan.timeRangeApplied,
          timeRange?.from && timeRange.to ? timeRange : undefined,
          question
        ).catch(error =>
          logFailure({
            stage: 'cache_write',
            category: 'infrastructure_failed',
            technicalCode: databaseCode(error),
          })
        )
      })
    }
    return response
  } catch (error) {
    const failure =
      error instanceof DbaiError
        ? error
        : new DbaiError(
            stage === 'formatting'
              ? 'sql_execution_failed'
              : 'infrastructure_failed',
            { cause: error }
          )
    logFailure({
      stage,
      category: failure.code,
      technicalCode: databaseCode(failure.cause ?? error),
    })
    throw failure
  }
}
