import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

test('schema synchronization interval defaults to zero and requires a nonnegative integer', () => {
  for (const [input, expected] of [
    [undefined, '0'],
    ['0', '0'],
    ['1', '1'],
    ['2147484', '2147484'],
    ['-1', null],
    ['1.5', null],
    ['invalid', null],
  ] as const) {
    const environment = {
      ...process.env,
      DATABASE_URL: 'postgres://test:test@127.0.0.1:1/test',
      REDIS_URL: 'redis://127.0.0.1:1',
      OPENAI_API_KEY: 'test-not-a-real-key',
      SCHEMA_SYNC_INTERVAL_SECONDS: input,
    }
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        "const { env } = require('./src/env.ts'); process.stdout.write(String(env.SCHEMA_SYNC_INTERVAL_SECONDS))",
      ],
      { env: environment, encoding: 'utf8', timeout: 10000 }
    )
    if (expected === null) assert.notEqual(result.status, 0)
    else {
      assert.equal(result.status, 0, result.stderr)
      assert.equal(result.stdout, expected)
    }
  }
})
