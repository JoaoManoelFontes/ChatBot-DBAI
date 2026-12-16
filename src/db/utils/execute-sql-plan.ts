import { pg } from '../pg/pg-client'
import { validateSqlPlan } from './verify-ai-query'

export const correctableSqlErrors: Readonly<Record<string, string>> = {
  '42601': 'SQL syntax error',
  '42703': 'Unknown column reference',
  '42P01': 'Unknown table reference',
  '42702': 'Ambiguous column reference',
  '42803': 'Invalid grouping or aggregation',
  '42804': 'Incompatible SQL types',
  '42883': 'Unknown function or operator signature',
}

export async function executeSqlPlan(value: unknown) {
  const plan = validateSqlPlan(value)
  return pg.begin('read only', sql => {
    // Extended protocol enforces one statement even when there are no params.
    const options = { prepare: true, simple: false }
    return sql.unsafe(plan.query, plan.params, options).values()
  })
}
