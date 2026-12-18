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

test('上限是每轮 12 次、每会话 60 次，相邻至少 300 毫秒', async () => {
  assert.equal(LIMITS.perRound, 12)
  assert.equal(LIMITS.perSession, 60)
  assert.equal(LIMITS.minIntervalMs, 300)

  const { counter, sleeps } = clock()
  await counter.acquire()
  assert.deepEqual(sleeps, [])
  await counter.acquire()
  assert.deepEqual(sleeps, [300])
  assert.ok(sleeps.every(ms => ms >= 300))
})

test('本轮满 12 次就停，新一轮可以继续，直到会话 60 次', async () => {
  const { counter } = clock()
  for (let i = 0; i < LIMITS.perRound; i++) await counter.acquire()
  await assert.rejects(counter.acquire(), (err) => err.code === 'LIMIT_ROUND')
  assert.equal(counter.sessionCount, 12)

  counter.startRound()
  await counter.acquire()
  assert.equal(counter.roundCount, 1)
  assert.equal(counter.sessionCount, 13)

  const more = clock()
  while (more.counter.sessionCount < LIMITS.perSession) {
    if (more.counter.roundCount >= LIMITS.perRound) more.counter.startRound()
    await more.counter.acquire()
  }
  assert.equal(more.counter.sessionCount, 60)
  await assert.rejects(more.counter.acquire(), (err) => err.code === 'LIMIT_SESSION')
  assert.equal(more.counter.sessionCount, 60)
})
