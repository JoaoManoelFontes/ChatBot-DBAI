export const errorStatus = {
  unrelated_question: 422,
  insufficient_information: 422,
  unsafe_query: 400,
  generation_failed: 500,
  sql_execution_failed: 500,
  infrastructure_failed: 503,
} as const

export class DbaiError extends Error {
  constructor(
    public readonly code: keyof typeof errorStatus,
    options?: ErrorOptions
  ) {
    super(code, options)
  }
}

export function databaseCode(error: unknown): string | undefined {
  if (
    error &&
    typeof error === 'object' &&
    'statusCode' in error &&
    typeof error.statusCode === 'number' &&
    Number.isInteger(error.statusCode) &&
    error.statusCode >= 100 &&
    error.statusCode <= 599
  ) {
    return `HTTP_${error.statusCode}`
  }
  if (error && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code)) {
      return code
    }
  }
}

export function executionError(error: unknown): DbaiError {
  if (error instanceof DbaiError) return error
  const code = databaseCode(error)
  return new DbaiError(
    code === '42501' || code === '25006'
      ? 'unsafe_query'
      : code?.startsWith('08') ||
          code?.startsWith('28') ||
          code?.startsWith('53') ||
          code?.startsWith('57') ||
          code?.startsWith('CONNECTION_') ||
          code === 'CONNECT_TIMEOUT' ||
          ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT'].includes(
            code ?? ''
          )
        ? 'infrastructure_failed'
        : 'sql_execution_failed',
    { cause: error }
  )
}
