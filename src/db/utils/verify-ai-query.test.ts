import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateSqlPlan } from './verify-ai-query'

const plan = (query: string, params: unknown[] = []) => ({
  query,
  params,
  type: 'table',
  timeRangeApplied: false,
})

test('binds repeated positional parameters and ignores quoted/commented text', () => {
  const cases = [
    'SELECT $1, $1, $2',
    `SELECT $1, $2, '$99', "$88", $$ $77 ; $$, $body$ $66 $body$`,
    'SELECT $1, $2 /* $9 /* $8 */ ; */ -- $7;\n;',
    "SELECT $1, $2, E'escaped\\' $9', 'double'' $8'",
    'SELECT $1 AS column$9, $2',
  ]
  for (const query of cases)
    assert.deepEqual(validateSqlPlan(plan(query, [null, true])).params, [
      null,
      true,
    ])
})

test('rejects disallowed SQL, multiple commands and invalid bindings/values', () => {
  const cases = [
    plan(''),
    plan('DELETE FROM anything'),
    plan('WITH x AS (SELECT 1) SELECT * FROM x'),
    plan('SELECT 1; SELECT 2'),
    plan('SELECT 1;;'),
    plan('SELECT $0', [1]),
    plan('SELECT $2', [1, 2]),
    plan('SELECT $1'),
    plan('SELECT 1', [1]),
    plan("SELECT '$1'", [1]),
    plan('SELECT $1', [{}]),
    plan('SELECT $1', [undefined]),
    plan('SELECT $1', [Number.NaN]),
    plan('SELECT $1', [Number.POSITIVE_INFINITY]),
    plan('SELECT $1', [Number.MAX_SAFE_INTEGER + 1]),
    plan("SELECT 'unterminated"),
    plan('SELECT /* unterminated'),
  ]
  for (const value of cases)
    assert.throws(() => validateSqlPlan(value), { code: 'unsafe_query' })
})
