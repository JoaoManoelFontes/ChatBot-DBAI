import { z } from 'zod'

export const grafanaResultSchema = z.object({
  columns: z.array(
    z.object({
      text: z.string(),
      type: z.enum(['time', 'string', 'number', 'boolean']),
    })
  ),
  rows: z.array(
    z.array(z.union([z.string(), z.number().finite(), z.boolean(), z.null()]))
  ),
  type: z.enum(['table', 'timeseries']),
})

export const answerSchema = z.object({
  grafana_result: z.array(grafanaResultSchema),
  generated_sql: z.string(),
  sql_params: z.object({
    param: z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])),
  }),
})

type ColumnType = z.infer<typeof grafanaResultSchema>['columns'][number]['type']

// Compare decimal values, including exponent notation, without rounding them.
function decimalKey(value: string): string | undefined {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(value)
  if (!match) return
  const digits = `${match[2]}${match[3] ?? ''}`.replace(/^0+/, '')
  if (!digits) return '0'
  const zeros = digits.length - digits.replace(/0+$/, '').length
  const exponent =
    BigInt(match[4] ?? 0) - BigInt(match[3]?.length ?? 0) + BigInt(zeros)
  return `${match[1] === '-' ? '-' : ''}${digits.slice(0, digits.length - zeros)}e${exponent}`
}

function exactNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) &&
      (!Number.isInteger(value) || Number.isSafeInteger(value))
      ? value
      : undefined
  }
  if (typeof value !== 'string' && typeof value !== 'bigint') return
  const text = String(value)
  const number = Number(text)
  if (
    !Number.isFinite(number) ||
    (Number.isInteger(number) && !Number.isSafeInteger(number))
  )
    return
  if (
    decimalKey(text) === undefined ||
    decimalKey(text) !== decimalKey(String(number))
  )
    return
  return number
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function formatPgResultToGrafana(
  result: readonly (readonly unknown[])[] & {
    columns: readonly { name: string; type: number }[]
  },
  type: 'table' | 'timeseries'
): z.infer<typeof grafanaResultSchema> {
  const numericOids = [20, 21, 23, 26, 700, 701, 1700]
  const temporalOids = [1082, 1114, 1184]
  const columns = result.columns.map((column, index) => {
    const values = result.map(row => row[index]).filter(value => value !== null)
    let columnType: ColumnType = 'string'
    if (
      numericOids.includes(column.type) &&
      values.every(value => exactNumber(value) !== undefined)
    ) {
      columnType = 'number'
    } else if (
      column.type === 16 &&
      values.every(value => typeof value === 'boolean')
    ) {
      columnType = 'boolean'
    } else if (
      temporalOids.includes(column.type) &&
      values.every(
        value => value instanceof Date && Number.isFinite(value.getTime())
      )
    ) {
      columnType = 'time'
    }
    return { text: column.name, type: columnType }
  })
  const rows = result.map(row =>
    columns.map((column, index) => {
      const value = row[index]
      if (value === null) return null
      if (column.type === 'number') return exactNumber(value) as number
      if (column.type === 'boolean') return value as boolean
      if (column.type === 'time') return (value as Date).getTime()
      return textValue(value)
    })
  )
  return grafanaResultSchema.parse({ columns, rows, type })
}
