/* 0.7：12-22 开发者自测查出的缺陷，每条一个回归测试。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readClues } from '../src/engine.js'
import { derive, clueSignature, planUpdate } from '../src/session.js'
import { narrow, EMPTY_MESSAGE, WIDE_LABEL } from '../src/narrow.js'
import { destination, distance } from '../src/geo.js'
import { createCallCounter, LIMITS } from '../src/amap-adapter.js'
import { createFakeAdapter } from '../src/amap-fake.js'

const fixtures = JSON.parse(await readFile(new URL('../fixtures/replay.json', import.meta.url), 'utf8'))
const O = [121.47, 31.23]
const poi = (id, name, location) => ({ id, name, address: '', location })
/** 可控的假地图：stores 按关键词给点；步行距离 = 直线 × 1.25。 */
function world(stores, { limit = Infinity } = {}) {
  const calls = []
  return {
    calls,
    async findPlace(name) { calls.push(['place', name]); return [poi('o', name, O)] },
    async searchNearby(k, c, r) {
      calls.push(['near', k, c, r])
      return (stores[k] || []).filter(p => distance(c, p.location) <= r)
        .sort((a, b) => distance(c, a.location) - distance(c, b.location)).slice(0, limit)
    },
    async walk(a, b) { calls.push(['walk']); return { distance: distance(a, b) * 1.25, steps: [{ distance: distance(a, b) * 1.25, path: [a, b] }] } }
  }
}
/** 和页面一样：由动作推出线索、签名，再决定要不要重算。 */
async function play(actions, map) {
  let sig = '', scene = null, runs = 0
  for (let i = 1; i <= actions.length; i++) {
    const d = derive(actions.slice(0, i))
    const clues = readClues(d.text)
    const next = clueSignature(clues, null, d.skips)
    if (planUpdate(sig, next, !!scene) === 'paint') continue
    scene = await narrow(clues, map, { skips: d.skips }); sig = next; runs++
  }
  return { scene, runs }
}
const say = (text, skip) => ({ t: 'say', text, skip: skip || null })
const chipOf = (scene, skip) => scene.ask.chips.find(c => c.skip === skip)

test('点「记不清」会往下问，不会停在原地', async () => {
  const map = world({})
  const acts = [say('从上海市人民广场出来，往东走五百米')]
  for (const field of ['landmark', 'turn', 'food']) {
    const { scene } = await play(acts, map)
    assert.equal(scene.ask && scene.ask.field, field)
    const chip = chipOf(scene, field)
    acts.push(say(chip.say, chip.skip))
  }
  const { scene } = await play(acts, map)
  assert.equal(scene.ask, null)
  assert.equal(scene.lanes.length, 1)
})

test('每个「记不清」按钮都只清自己那一项', async () => {
  const base = '从上海市人民广场出来，往东走五百米，巷口有家药店，左拐，好像卖馄饨。'
  const full = readClues(base)
  const seen = {}
  for (const [field, text] of [['origin', ''], ['direction', '从上海市人民广场出来'], ['meters', '从上海市人民广场出来，往东走'],
    ['landmark', '从上海市人民广场出来，往东走五百米'], ['turn', '从上海市人民广场出来，往东走五百米，巷口记不清了'],
    ['food', '从上海市人民广场出来，往东走五百米，巷口记不清了，左拐']]) {
    const scene = await narrow(readClues(text), world({}))
    assert.equal(scene.ask && scene.ask.field, field, field)
    const after = readClues(base + chipOf(scene, field).say)
    for (const k of ['origin', 'direction', 'meters', 'landmark', 'turn', 'food']) {
      assert.equal(after[k], k === field ? null : full[k], field + ' → ' + k)
    }
    seen[field] = true
  }
  assert.equal(Object.keys(seen).length, 6)
})

test('嘴上说「忘了」和点按钮一样，不再追问同一项', async () => {
  const scene = await narrow(readClues('从上海市人民广场出来，往东走五百米，路口有啥忘了，拐哪边记不清了，卖馄饨的'), world({}))
  assert.equal(scene.ask, null)
  assert.equal(scene.lanes.length, 1)
})

test('「拐哪边记不清」保留已说的方向；「店名忘了」保留品类', () => {
  const a = readClues('往南走一公里半，拐哪边记不清了')
  assert.equal(a.direction, '南'); assert.equal(a.turn, null); assert.equal(a.turnKnown, true)
  assert.equal(readClues('左拐，方向记不清了').turn, '左')
  assert.equal(readClues('卖馄饨的，店名忘了').food, '馄饨')
})

test('含「胡同」「走」等字的真地名能当起点，泛指的不能', () => {
  assert.equal(readClues('从黑芝麻胡同小学东门出来').origin, '黑芝麻胡同小学')
  assert.equal(readClues('从方砖厂胡同出来').origin, '方砖厂胡同')
  assert.equal(readClues('从走马楼出来').origin, '走马楼')
  for (const t of ['从那条胡同出来', '从小胡同出来', '从胡同出来', '从一条小巷出来']) assert.equal(readClues(t).origin, null, t)
})

test('门名不是行走方向；「往东门走」才是', () => {
  assert.equal(readClues('从黑芝麻胡同小学东门出来，走三四百米').direction, null)
  assert.equal(readClues('从人民广场出来，往东门走').direction, '东')
})

test('没有巷口标志：按直线折算距离，在范围内给候选，最多 3 家', async () => {
  const at = (deg, m) => destination(O, deg, m)
  const map = world({ 馄饨: [
    poi('hit', '目标', at(100, 480)), poi('b', '乙', at(80, 500)), poi('c', '丙', at(95, 560)), poi('d', '丁', at(90, 640)),
    poi('near', '起点旁', at(90, 100)), poi('west', '反方向', at(270, 480))
  ] })
  const scene = await narrow(readClues('从上海市人民广场出来，往东走六百米，巷口记不清了，拐哪边记不清了，卖馄饨'), map)
  assert.ok(Math.abs(distance(O, scene.mouths[0].location) - 480) < 2)
  const ids = scene.lanes[0].pois.map(p => p.id)
  assert.equal(ids[0], 'hit'); assert.equal(ids.length, 3)
  assert.ok(!ids.includes('near') && !ids.includes('west'))
  assert.equal(scene.lanes[0].wide, true)
  assert.ok(scene.lanes[0].pois.every(p => p.label === WIDE_LABEL))
})

test('没有巷口标志但说了往左：右手边的店不算', async () => {
  const mouth = destination(O, 90, 480)
  const map = world({ 馄饨: [poi('left', '左', destination(mouth, 0, 100)), poi('right', '右', destination(mouth, 180, 100))] })
  const scene = await narrow(readClues('从上海市人民广场出来，往东走六百米，巷口记不清了，左拐，卖馄饨'), map)
  assert.deepEqual(scene.lanes[0].pois.map(p => p.id), ['left'])
})

test('长距离地标：起点附近同类再多也不会挤掉远处那家', async () => {
  const crowd = Array.from({ length: 60 }, (_, i) => poi('x' + i, '近', destination(O, i * 6, 200 + i)))
  const far = poi('far', '远处超市', destination(O, 180, 1200))
  const map = world({ 超市: [...crowd, far] }, { limit: 25 })
  const scene = await narrow(readClues('从广州市陈家祠出来，往南走一公里半，巷口有家超市'), map)
  assert.deepEqual(scene.mouths.map(m => m.id), ['far'])
})

test('标志对不上：退到按距离画的巷段，不给店名，也不多花调用', async () => {
  const map = world({ 馄饨: [poi('w', '馄饨店', destination(O, 0, 480))] })
  const scene = await narrow(readClues('从上海市人民广场出来，往北走六百米，巷口有家药店，右拐，卖馄饨'), map)
  assert.equal(scene.empty, false)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.match(scene.lanes[0].note, /药店/)
  assert.equal(map.calls.filter(c => c[0] === 'near').length, 1)
})

test('标志对不上又没说多远：照旧说没对上', async () => {
  const scene = await narrow(readClues('从上海市人民广场出来，往北走，巷口有家药店'), world({}), { skips: { meters: true } })
  assert.equal(scene.empty, true)
  assert.equal(scene.message, EMPTY_MESSAGE)
})

test('回放数据走完「全都记不清」也不超过会话 60 次', async () => {
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async ms => { t += ms } })
  const scene = await narrow(readClues('从上海市人民广场出来，往东走五百米，巷口记不清了，左右忘了，卖馄饨'), createFakeAdapter({ fixtures, counter }))
  assert.equal(scene.stopped, false)
  assert.ok(counter.roundCount <= LIMITS.perSession)
  assert.ok(counter.sessionCount <= LIMITS.perSession)
})

test('方向和标志都不记得：说清还缺什么，不默认朝北画', async () => {
  const map = world({ 面馆: [poi('n', '北面的店', destination(O, 0, 300))] })
  const scene = await narrow(readClues('从黑芝麻胡同小学东门出来，走三四百米，方向记不清了，巷口记不清了，吃面的'), map, { skips: { city: true } })
  assert.deepEqual(scene.lanes, [])
  assert.match(scene.message, /方向/)
  assert.equal(map.calls.length, 1)
})
