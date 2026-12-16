import { DbaiError } from '../../services/dbai-error'
import { sqlPlanSchema } from '../../services/generate-sql-plan'

export function isSafeQuery(query: string): boolean {
  if (!query || query.trim().length === 0) {
    return false
  }
  return query.trim().toLowerCase().startsWith('select')
}

// Scan quoting/comments and bindings only; PostgreSQL validates SQL grammar.
export function validateSqlPlan(value: unknown) {
  const parsed = sqlPlanSchema.safeParse(value)
  if (!parsed.success) throw new DbaiError('unsafe_query')
  const plan = parsed.data
  if (!isSafeQuery(plan.query)) throw new DbaiError('unsafe_query')
  const sql = plan.query
  let visible = ''
  let i = 0
  while (i < sql.length) {
    const start = i
    if (sql.startsWith('--', i)) {
      const end = sql.slice(i).search(/[\r\n]/)
      i = end < 0 ? sql.length : i + end
    } else if (sql.startsWith('/*', i)) {
      let depth = 1
      i += 2
      while (i < sql.length && depth) {
        if (sql.startsWith('/*', i)) {
          depth++
          i += 2
        } else if (sql.startsWith('*/', i)) {
          depth--
          i += 2
        } else i++
      }
      if (depth) throw new DbaiError('unsafe_query')
    } else if (sql[i] === "'" || sql[i] === '"') {
      const quote = sql[i++]
      const escaped = quote === "'" && /(?:^|\W)[eE]$/.test(sql.slice(0, start))
      let closed = false
      while (i < sql.length) {
        if (escaped && sql[i] === '\\') {
          i += 2
          continue
        }
        if (sql[i++] !== quote) continue
        if (sql[i] === quote) {
          i++
          continue
        }
        closed = true
        break
      }
      if (!closed) throw new DbaiError('unsafe_query')
    } else {
      const tag = /^\$(?:[A-Za-z_][A-Za-z_0-9]*)?\$/.exec(sql.slice(i))
      if (tag && !/[\w$]/.test(sql[i - 1] ?? '')) {
        const end = sql.indexOf(tag[0], i + tag[0].length)
        if (end < 0) throw new DbaiError('unsafe_query')
        i = end + tag[0].length
      } else {
        visible += sql[i++]
        continue
      }
    }
    visible += ' '
  }
  if (visible.replace(/;\s*$/, '').includes(';')) {
    throw new DbaiError('unsafe_query')
  }
  const indices = new Set(
    [...visible.matchAll(/(?<![\w$])\$(\d+)\b/g)].map(match => Number(match[1]))
  )
  if (
    indices.size !== plan.params.length ||
    [...indices].some(index => index < 1 || index > plan.params.length)
  )
    throw new DbaiError('unsafe_query')
  return plan
}
