import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import {
  composeSchema,
  physicalChecksum,
  registrySchema,
} from '../../utils/normalize-schema'

test(
  'disposable Redis survives restart/recreation and rejects persistence failures',
  {
    skip: process.env.SCHEMA_DOCKER_TEST !== '1',
  },
  () => {
    const name = `dbai-schema-persistence-test-${process.pid}`
    const volume = `${name}-data`
    const docker = (...args: string[]) =>
      execFileSync('docker', args, {
        encoding: 'utf8',
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    const cli = (...args: string[]) =>
      docker('exec', name, 'redis-cli', '--raw', ...args)
    function ready() {
      docker(
        'exec',
        name,
        'sh',
        '-c',
        'for i in $(seq 1 100); do redis-cli ping 2>/dev/null | grep -q PONG && exit 0; sleep 0.1; done; exit 1'
      )
    }
    function start() {
      docker(
        'run',
        '--detach',
        '--name',
        name,
        '--mount',
        `type=volume,source=${volume},target=/data`,
        '--env',
        'REDIS_ARGS=--appendonly yes --appendfsync everysec --maxmemory-policy noeviction --enable-protected-configs yes',
        'redis/redis-stack-server:latest'
      )
      ready()
    }
    const physical = {
      schema: [
        {
          schemaName: 'public',
          name: 'events',
          description: null,
          columns: [
            {
              name: 'at',
              type: 'date',
              dataType: 'date',
              description: null,
              null: true,
              default: null,
              primary: false,
              unique: false,
            },
          ],
        },
      ],
      relations: [],
    }
    const metadata = {
      tables: [
        {
          schemaName: 'public',
          name: 'events',
          enabled: false,
          time_column: 'at',
          columns: [{ name: 'at', enabled: false }],
        },
      ],
    }
    const now = new Date().toISOString()
    const document = JSON.stringify(
      registrySchema.parse({
        physicalSchema: physical,
        metadata,
        invalidMetadata: [
          {
            schemaName: 'public',
            name: 'removed',
            field: 'enabled',
            value: false,
            reason: 'table_removed',
          },
        ],
        effectiveSchema: composeSchema(physical, metadata),
        physicalChecksum: physicalChecksum(physical),
        createdAt: now,
        lastSyncedAt: now,
        updatedAt: now,
        version: 7,
        revision: 12,
      })
    )
    try {
      start()
      assert.equal(cli('SET', 'dbai:schema:registry', document), 'OK')
      assert.equal(cli('TTL', 'dbai:schema:registry'), '-1')
      assert.ok(cli('CONFIG', 'GET', 'appendonly').endsWith('yes'))
      assert.ok(cli('CONFIG', 'GET', 'appendfsync').endsWith('everysec'))
      assert.ok(cli('CONFIG', 'GET', 'maxmemory-policy').endsWith('noeviction'))
      docker('restart', name)
      ready()
      assert.equal(cli('GET', 'dbai:schema:registry'), document)
      docker('stop', name)
      docker('rm', name)
      start()
      assert.equal(cli('GET', 'dbai:schema:registry'), document)
      assert.equal(cli('TTL', 'dbai:schema:registry'), '-1')

      assert.equal(cli('CONFIG', 'SET', 'save', '3600 1'), 'OK')
      assert.equal(cli('CONFIG', 'SET', 'dir', '/proc'), 'OK')
      cli('BGSAVE')
      docker(
        'exec',
        name,
        'sh',
        '-c',
        'for i in $(seq 1 100); do redis-cli info persistence | grep -q rdb_last_bgsave_status:err && exit 0; sleep 0.1; done; exit 1'
      )
      assert.match(cli('SET', 'dbai:schema:registry', '{}'), /MISCONF/)
      assert.equal(cli('GET', 'dbai:schema:registry'), document)
    } finally {
      docker('rm', '--force', name)
      docker('volume', 'rm', volume)
    }
  }
)
