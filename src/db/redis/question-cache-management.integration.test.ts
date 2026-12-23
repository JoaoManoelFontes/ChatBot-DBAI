import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { physicalChecksum } from '../../utils/normalize-schema'

test(
  'disposable Redis: question SCAN, TTL, invalidation and conditional effects',
  {
    skip: process.env.QUESTION_DOCKER_TEST !== '1',
  },
  async t => {
    const name = `dbai-question-test-${process.pid}`
    const docker = (...args: string[]) =>
      execFileSync('docker', args, {
        encoding: 'utf8',
        timeout: 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
    docker(
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '--publish',
      '127.0.0.1::6379',
      'redis/redis-stack-server:latest'
    )
    t.after(() => {
      docker('rm', '--force', name)
    })
    const port = docker('port', name, '6379/tcp').split(':').at(-1)
    assert.match(port ?? '', /^\d+$/)
    process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test'
    process.env.REDIS_URL = `redis://127.0.0.1:${port}`
    process.env.OPENAI_API_KEY = 'test-not-a-real-key'
    const { redis, storeQueryForQuestion, getQueryByQuestion } = await import(
      './redis-client'
    )
    t.after(() => redis.disconnect())
    if (redis.status !== 'ready')
      await new Promise<void>((resolve, reject) => {
        redis.once('ready', resolve)
        redis.once('error', reject)
      })
    const { registryKey } = await import('./schema-registry')
    const { readQuestionBatch } = await import('./question-cache-management')
    const { listQuestions, invalidateQuestion, invalidateQuestions } =
      await import('../../services/question-management-service')
    const physical = { schema: [], relations: [] }
    const registry = {
      physicalSchema: physical,
      metadata: { tables: [] },
      invalidMetadata: [],
      effectiveSchema: physical,
      physicalChecksum: physicalChecksum(physical),
      createdAt: '2026-01-01T00:00:00.000Z',
      version: 1,
      lastSyncedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    const bytes = JSON.stringify(registry)
    await redis.set(registryKey, bytes)
    await redis.set('other:cache', 'preserve', 'EX', 300)
    const otherExpiry = await redis.call('PEXPIRETIME', 'other:cache')
    assert.deepEqual(await listQuestions(), { questions: [], nextCursor: null })

    for (let index = 0; index < 125; index++) {
      await storeQueryForQuestion(
        `Pergunta ${index}`,
        'SELECT 1',
        { param: [] },
        'table',
        registry,
        false
      )
    }
    let cursor: string | undefined
    const ids = new Set<string>()
    do {
      const page = await listQuestions({
        cursor,
        limit: 10,
        search: 'PERGUNTA',
      })
      for (const question of page.questions) ids.add(question.id)
      cursor = page.nextCursor ?? undefined
    } while (cursor)
    assert.equal(ids.size, 125)
    const id = [...ids][0]
    const key = Buffer.from(id, 'base64url').toString()
    await redis.expire(key, 120)
    const deadline = await redis.call('PEXPIRETIME', key)
    const entry = JSON.parse((await redis.get(key)) ?? '')
    const response = await listQuestions({ search: entry.question })
    const listed = response.questions.find(question => question.id === id)
    assert.ok(listed)
    assert.ok(listed.ttl > 0 && listed.ttl <= 120)
    assert.equal(await redis.call('PEXPIRETIME', key), deadline)

    entry.question = undefined
    await redis.set(key, JSON.stringify(entry), 'EX', 120)
    assert.equal(
      (await listQuestions()).questions.some(question => question.id === id),
      false
    )
    // The engine can still read a valid legacy value by its original question.
    const originalQuestion = listed.question
    assert.ok(await getQueryByQuestion(originalQuestion, registry))
    assert.equal('question' in JSON.parse((await redis.get(key)) ?? ''), false)

    const expiringKey = `grafana_question_cache:${registry.createdAt}:v1:${'f'.repeat(64)}`
    await redis.set(
      expiringKey,
      JSON.stringify({ ...entry, question: 'Expiring' }),
      'PX',
      1
    )
    await setTimeout(20)
    assert.deepEqual(await readQuestionBatch([expiringKey], registry), [])
    await invalidateQuestion(id)
    await invalidateQuestion(id)
    assert.equal(await redis.exists(key), 0)

    await redis.set('grafana_question_cache:legacy', '{}', 'EX', 3600)
    const previousKey = `grafana_question_cache:${registry.createdAt}:v99:${'a'.repeat(64)}`
    await redis.set(previousKey, '{}', 'EX', 3600)
    const nextRegistry = { ...registry, version: 2 }
    await redis.set(registryKey, JSON.stringify(nextRegistry))
    assert.deepEqual(await listQuestions(), { questions: [], nextCursor: null })
    await storeQueryForQuestion(
      'obsolete publication',
      'SELECT 1',
      { param: [] },
      'table',
      registry,
      false
    )
    assert.equal(
      await getQueryByQuestion('obsolete publication', registry),
      null
    )
    const oldId = [...ids][1]
    const oldKey = Buffer.from(oldId, 'base64url').toString()
    await redis.expire(oldKey, 120)
    const oldDeadline = await redis.call('PEXPIRETIME', oldKey)
    const oldText = JSON.parse((await redis.get(oldKey)) ?? '').question
    assert.ok(await getQueryByQuestion(oldText, registry))
    assert.equal(await redis.call('PEXPIRETIME', oldKey), oldDeadline)
    const currentBytes = await redis.get(registryKey)
    await invalidateQuestions()
    assert.equal(await redis.dbsize(), 2)
    assert.equal(await redis.get(registryKey), currentBytes)
    assert.equal(await redis.get('other:cache'), 'preserve')
    assert.equal(await redis.call('PEXPIRETIME', 'other:cache'), otherExpiry)
    // Current queries may repopulate; obsolete snapshots remain unable to publish.
    await storeQueryForQuestion(
      'current publication',
      'SELECT 1',
      { param: [] },
      'table',
      nextRegistry,
      false
    )
    assert.equal((await listQuestions()).questions.length, 1)
    await storeQueryForQuestion(
      'obsolete publication',
      'SELECT 1',
      { param: [] },
      'table',
      registry,
      false
    )
    assert.equal(await redis.dbsize(), 3)
  }
)
