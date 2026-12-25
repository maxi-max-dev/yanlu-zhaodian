import test from 'node:test'
import assert from 'node:assert/strict'
import { createCallCounter, LIMITS } from '../src/amap-adapter.js'

function clock() {
  let t = 0
  const sleeps = []
  const counter = createCallCounter({
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms)
      t += ms
    }
  })
  return { counter, sleeps, time: () => t }
}

test('没有每轮硬上限；每会话 60 次，相邻至少 300 毫秒', async () => {
  assert.equal(LIMITS.perRound, undefined)
  assert.equal(LIMITS.perSession, 60)
  assert.equal(LIMITS.minIntervalMs, 300)
  assert.equal(LIMITS.maxWalkRoutes, 6)

  const { counter, sleeps } = clock()
  await counter.acquire()
  assert.deepEqual(sleeps, [])
  await counter.acquire()
  assert.deepEqual(sleeps, [300])
  assert.ok(sleeps.every(ms => ms >= 300))
})

test('同一轮可以超过 12 次，会话满 60 次后拒绝', async () => {
  const { counter } = clock()
  for (let i = 0; i < 13; i++) await counter.acquire()
  assert.equal(counter.roundCount, 13)
  assert.equal(counter.sessionCount, 13)

  counter.startRound()
  await counter.acquire()
  assert.equal(counter.roundCount, 1)
  assert.equal(counter.sessionCount, 14)

  const more = clock()
  while (more.counter.sessionCount < LIMITS.perSession) await more.counter.acquire()
  assert.equal(more.counter.sessionCount, 60)
  await assert.rejects(more.counter.acquire(), (err) => err.code === 'LIMIT_SESSION')
  assert.equal(more.counter.sessionCount, 60)
  await assert.rejects(more.counter.acquire({ round: false }), (err) => err.code === 'LIMIT_SESSION')
  assert.equal(more.counter.sessionCount, 60)
})

test('并发第 61 次被拒，前 60 次都计入且间隔仍至少 300 毫秒', async () => {
  const { counter, sleeps } = clock()
  const results = await Promise.allSettled(Array.from({ length: 61 }, () => counter.acquire()))
  const ok = results.filter(r => r.status === 'fulfilled')
  const bad = results.filter(r => r.status === 'rejected')
  assert.equal(ok.length, 60)
  assert.equal(bad.length, 1)
  assert.equal(bad[0].reason.code, 'LIMIT_SESSION')
  assert.equal(counter.sessionCount, 60)
  assert.equal(counter.roundCount, 60)
  assert.deepEqual(ok.map(r => r.value.session), Array.from({ length: 60 }, (_, i) => i + 1))
  assert.equal(sleeps.length, 59)
  assert.ok(sleeps.every(ms => ms >= 300))
})
