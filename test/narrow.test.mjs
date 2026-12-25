import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readClues } from '../src/engine.js'
import { createCallCounter, LIMITS } from '../src/amap-adapter.js'
import { createFakeAdapter } from '../src/amap-fake.js'
import { narrow, applyExclusions, LANE_TEXT, POI_LABEL } from '../src/narrow.js'
import { REPLAY_EXAMPLE as EXAMPLE } from '../examples.js'

const fixtures = JSON.parse(await readFile(new URL('../fixtures/replay.json', import.meta.url), 'utf8'))

function adapter() {
  let t = 0
  const counter = createCallCounter({
    now: () => t,
    sleep: async (ms) => { t += ms }
  })
  return { counter, adapter: createFakeAdapter({ fixtures, counter }) }
}

test('回放跑完示例：巷段和馄饨 POI', async () => {
  const { counter, adapter: map } = adapter()
  const clues = readClues(EXAMPLE.lines.join('。'))
  assert.equal(clues.origin, '上海市人民广场')
  assert.equal(clues.city, '上海')
  assert.equal(clues.direction, '东')
  assert.equal(clues.meters, 500)
  assert.equal(clues.turn, '右')
  assert.equal(clues.landmark, '药店')
  assert.equal(clues.food, '馄饨')

  const scene = await narrow(clues, map)
  assert.equal(scene.empty, false)
  assert.equal(scene.ask, null)
  assert.equal(scene.mouths.length, 1)
  assert.equal(scene.mouths[0].id, 'fx-pharmacy-east')
  assert.equal(scene.lanes.length, 1)
  assert.equal(scene.lanes[0].text, LANE_TEXT)
  assert.equal(scene.lanes[0].pois.length, 1)
  assert.equal(scene.lanes[0].pois[0].id, 'fx-wonton')
  assert.equal(scene.lanes[0].pois[0].name, '巷里馄饨')
  assert.equal(scene.lanes[0].pois[0].label, POI_LABEL)
  assert.ok(counter.sessionCount <= LIMITS.perSession)
  assert.ok(counter.sessionCount >= 3)
})

test('标志对不上时只留估计的巷段，不用最近的店顶上（0.7 改）', async () => {
  const { adapter: map } = adapter()
  const clues = readClues('从上海市人民广场出来，往北走五百米，巷口有家药店，右拐进小巷，好像卖馄饨')
  const scene = await narrow(clues, map)
  assert.equal(scene.empty, false)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.match(scene.lanes[0].note, /药店/)
})

test('没有这种品类时保留巷段，不编店名', async () => {
  const { adapter: map } = adapter()
  const clues = readClues('从上海市人民广场出来，往东走五百米，巷口有家药店，右拐进小巷，好像卖咖啡')
  const scene = await narrow(clues, map)
  assert.equal(scene.empty, false)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.equal(scene.lanes[0].text, LANE_TEXT)
})

test('同名地点停下来点选，不猜', async () => {
  const { adapter: map } = adapter()
  const clues = readClues('从同名商场出来。在上海市')
  assert.equal(clues.origin, '同名商场')
  assert.equal(clues.city, '上海')
  const scene = await narrow(clues, map)
  assert.equal(scene.needChoice, true)
  assert.equal(scene.choices.length, 2)
  assert.deepEqual(scene.lanes, [])
})

test('高德调用失败不重试', async () => {
  let calls = 0
  const counter = {
    acquire: async () => {
      calls += 1
      throw new Error('boom')
    },
    startRound() {}
  }
  const map = createFakeAdapter({ fixtures, counter })
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  assert.equal(scene.stopped, true)
  assert.equal(calls, 1)
  assert.equal(scene.message, 'boom')
})

test('排除候选后，没对上的巷段回到未确认', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  const poiId = scene.lanes[0].pois[0].id
  const next = applyExclusions(scene, [poiId])
  assert.deepEqual(next.lanes[0].pois, [])
  assert.equal(next.lanes[0].text, LANE_TEXT)
})
