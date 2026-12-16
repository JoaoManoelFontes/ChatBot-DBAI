import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatPgResultToGrafana } from './pg-to-grafana'

function result(types: number[], rows: unknown[][]) {
  return Object.assign(rows, {
    columns: types.map((type, i) => ({ name: `c${i}`, type })),
  })
}

test('uses metadata order, preserves null/boolean and converts dates locally', () => {
  const date = new Date('2026-01-01T00:00:00Z')
  const output = formatPgResultToGrafana(
    result(
      [1184, 23, 16, 25],
      [
        [null, null, null, null],
        [date, 42, false, 'text'],
      ]
    ),
    'timeseries'
  )
  assert.deepEqual(
    output.columns.map(c => c.type),
    ['time', 'number', 'boolean', 'string']
  )
  assert.deepEqual(output.rows, [
    [null, null, null, null],
    [date.getTime(), 42, false, 'text'],
  ])
  assert.equal(output.type, 'timeseries')
})

test('keeps empty results metadata and selected visualization', () => {
  for (const type of ['table', 'timeseries'] as const) {
    const output = formatPgResultToGrafana(result([1184, 1700, 16], []), type)
    assert.deepEqual(
      output.columns.map(c => c.type),
      ['time', 'number', 'boolean']
    )
    assert.deepEqual(output.rows, [])
    assert.equal(output.type, type)
  }
})

test('converts exact numeric text but preserves precision consistently across columns', () => {
  const output = formatPgResultToGrafana(
    result(
      [20, 1700, 1700, 1700, 1700],
      [
        ['42', '0.10', '1.25', '0.1', '1e-7'],
        ['9007199254740993', '0.10000000000000001', '2.50', 'NaN', '0.0000002'],
      ]
    ),
    'table'
  )
  assert.deepEqual(
    output.columns.map(c => c.type),
    ['string', 'string', 'number', 'string', 'number']
  )
  assert.deepEqual(output.rows, [
    ['42', '0.10', 1.25, '0.1', 1e-7],
    ['9007199254740993', '0.10000000000000001', 2.5, 'NaN', 2e-7],
  ])
})

test('preserves text dates without timezone inference and serializes non-scalars', () => {
  const output = formatPgResultToGrafana(
    result(
      [1114, 1082, 3802, 1009],
      [['2026-01-01 12:30:00', '2026-01-01', { enabled: false }, ['a', 'b']]]
    ),
    'table'
  )
  assert.ok(output.columns.every(c => c.type === 'string'))
  assert.deepEqual(output.rows, [
    ['2026-01-01 12:30:00', '2026-01-01', '{"enabled":false}', '["a","b"]'],
  ])
})
