export function formatPgResultToGrafana(result: any[]): {
  columns: { text: string; type: string }[]
  rows: any[][]
  type: 'table'
} {
  if (!result || result.length === 0) {
    return { columns: [], rows: [], type: 'table' }
  }

  const sample = result[0]
  const columns = Object.keys(sample).map(key => ({
    text: key,
    type:
      typeof sample[key] === 'number'
        ? 'number'
        : sample[key] instanceof Date
          ? 'time'
          : 'string',
  }))

  const rows = result.map(row =>
    columns.map(col => {
      const val = row[col.text]
      return val instanceof Date ? val.getTime() : val
    })
  )

  return { columns, rows, type: 'table' }
}
