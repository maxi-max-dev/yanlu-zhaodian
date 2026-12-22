import test from 'node:test'
import assert from 'node:assert/strict'
import { readClues, meterTolerance } from '../src/engine.js'
import { derive, clueSignature, planUpdate } from '../src/session.js'

test('起点是自由地名，origin 是字符串', () => {
  const a = readClues('从上海市人民广场出来')
  assert.equal(a.origin, '上海市人民广场')
  assert.equal(a.city, '上海')
  assert.equal(a.originKnown, true)
  assert.equal(typeof a.origin, 'string')

  const b = readClues('在人民广场旁边')
  assert.equal(b.origin, '人民广场')
  assert.equal(b.direction, null)
})

test('门向从地名里拆开，不当行走方向（0.7 改）', () => {
  const gate = readClues('从人民广场东门出来')
  assert.equal(gate.origin, '人民广场')
  assert.equal(gate.direction, null)

  const later = readClues('从人民广场东门出来，往南走半公里')
  assert.equal(later.origin, '人民广场')
  assert.equal(later.direction, '南')
  assert.equal(later.meters, 500)
})

test('半公里、五百米、0.5公里都是 500 米', () => {
  assert.equal(readClues('往东走半公里').meters, 500)
  assert.equal(readClues('往东走五百米').meters, 500)
  assert.equal(readClues('往东走0.5公里').meters, 500)
  assert.equal(readClues('往东走五百米').direction, '东')
  assert.equal(meterTolerance(500), 75)
  assert.equal(meterTolerance(100), 60)
})

test('左右是约数，单独的右和右拐才是转向；又拐不是右拐', () => {
  assert.equal(readClues('五百米左右').turn, null)
  assert.equal(readClues('五百米左右').meters, 500)
  assert.equal(readClues('往东走五百米左右').turn, null)
  assert.equal(readClues('左右').turn, null)
  assert.equal(readClues('右拐进小巷').turn, '右')
  assert.equal(readClues('走了0.5公里，右').turn, '右')
  assert.equal(readClues('五百米左右右拐').turn, '右')
  assert.equal(readClues('我从东门出来走了五百米又拐进一条小巷').turn, null)
  assert.equal(readClues('我从东门出来走了五百米又拐进一条小巷').direction, null)
  assert.equal(readClues('我从东门出来走了五百米又拐进一条小巷').meters, 500)
})

test('否定和改口以后说为准', () => {
  const dir = readClues('不是往东，是往西')
  assert.equal(dir.direction, '西')

  const both = readClues('往东走五百米，不对，是往西走两百米')
  assert.equal(both.direction, '西')
  assert.equal(both.meters, 200)

  const land = readClues('从人民广场出来，往东走五百米，不是药店，巷口有家银行')
  assert.equal(land.origin, '人民广场')
  assert.equal(land.landmark, '银行')
  assert.equal(land.meters, 500)

  const food = readClues('不是卖馄饨，好像卖面')
  assert.equal(food.food, '面馆')
})

test('记不清会清空对应字段，并标成已知的空', () => {
  const origin = readClues('从人民广场出来。起点记不清了')
  assert.equal(origin.origin, null)
  assert.equal(origin.originKnown, true)

  const direction = readClues('往东走。方向记不清了')
  assert.equal(direction.direction, null)
  assert.equal(direction.directionKnown, true)

  assert.equal(readClues('卖什么记不清了').food, null)
  assert.equal(readClues('卖什么记不清了').foodKnown, true)
  assert.equal(readClues('巷口记不清了').landmark, null)
  assert.equal(readClues('巷口记不清了').landmarkKnown, true)
  assert.equal(readClues('左还是右记不清').turn, null)
  assert.equal(readClues('左还是右记不清').turnKnown, true)
})

test('撤回上一句后，线索和签名跟着变', () => {
  let actions = [
    { t: 'say', text: '从人民广场出来' },
    { t: 'say', text: '往东走五百米' }
  ]
  assert.equal(readClues(derive(actions).text).direction, '东')
  actions = actions.slice(0, -1)
  const undone = derive(actions)
  assert.equal(readClues(undone.text).direction, null)
  assert.equal(readClues(undone.text).origin, '人民广场')

  const corrected = derive([{ t: 'say', text: '往东走五百米' }, { t: 'say', text: '不对，往西走两百米' }])
  assert.equal(readClues(corrected.text).direction, '西')
  assert.equal(readClues(corrected.text).meters, 200)

  const clues = readClues('从人民广场出来')
  const sig = clueSignature(clues, null)
  assert.equal(planUpdate(sig, sig, true), 'paint')
  assert.equal(planUpdate(sig, clueSignature(readClues('从人民广场出来，往东走'), null), true), 'fetch')
})

test('后说的城市覆盖先说的，名单外城市可识别', () => {
  assert.equal(readClues('从上海市人民广场出来。不对，在杭州，从西湖出来').city, '杭州')
  assert.equal(readClues('在嘉兴市，从南湖出来').city, '嘉兴')
  assert.equal(readClues('巷口有家超市').city ?? null, null)
})

test('下一句的「不对」不否定上一句的品类', () => {
  const c = readClues('巷口有家药店。左拐进小巷。好像卖馄饨。不对，应该是右拐')
  assert.equal(c.food, '馄饨')
  assert.equal(c.turn, '右')
})

test('「市场」「市中心」不当城市', () => {
  for (const t of ['我在海鲜市场旁边，往北走', '从人民市场出来', '从火车站出来，旁边是农贸市场', '从火车站去市中心']) {
    assert.equal(readClues(t).city, null, t)
  }
  assert.equal(readClues('在嘉兴市，从火车站出来').city, '嘉兴')
})

