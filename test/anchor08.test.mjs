import test from 'node:test'
import assert from 'node:assert/strict'
import { bearing, distance } from '../src/geo.js'
import {
  inferOffset, validLocation, formatGcj, listAnchors, nextAnchorState,
  enrichClues, markerTitle, landmarkNav, guessNav, bearingFromClick,
  DEFAULT_OFFSET_M, OFFSET_PRESETS
} from '../src/anchor.js'

const origin = [121.5, 31.23]

test('没有方向不出推测点，也不用来向代替', () => {
  const none = inferOffset(origin, { metres: 20, arrival: 90 })
  assert.equal(none.point, null)
  assert.equal(none.reason, 'no-direction')
  const forgot = inferOffset(origin, { side: '记不清', metres: 20, arrival: 180 })
  assert.equal(forgot.point, null)
  assert.equal(forgot.reason, 'no-direction')
  const east = inferOffset(origin, { side: '东', metres: 20, arrival: 180 })
  assert.ok(Math.abs(bearing(origin, east.point) - 90) < 1)
})

test('非法坐标拒绝', () => {
  const bad = [null, undefined, [], [121.5], [Number.NaN, 31.23], [121.5, Number.NaN], [121.5, Infinity], [200, 31], [121.5, 99], ['121.5', 31.23], [null, 31.23]]
  for (const loc of bad) {
    assert.equal(validLocation(loc), null, JSON.stringify(loc))
    const r = inferOffset(loc, { side: '北', metres: 20 })
    assert.equal(r.point, null)
    assert.equal(r.reason, 'bad-coord')
    assert.equal(formatGcj(loc), '')
  }
  const click = bearingFromClick(origin, [999, 0])
  assert.equal(click.bearing, null)
  assert.equal(click.reason, 'bad-coord')
})

test('方位和距离：默认 20 米，10/40/自填可调', () => {
  assert.equal(DEFAULT_OFFSET_M, 20)
  assert.deepEqual(OFFSET_PRESETS, [10, 20, 40])
  for (const [side, deg, metres] of [['东', 90, 20], ['南', 180, 10], ['西', 270, 40], ['北', 0, 15]]) {
    const r = inferOffset(origin, { side, metres })
    assert.equal(r.reason, '')
    assert.ok(Math.abs(distance(origin, r.point) - metres) < 0.6, side)
    assert.ok(Math.abs(bearing(origin, r.point) - deg) < 1, side)
  }
  const typed = inferOffset(origin, { side: '东', metres: '25米' })
  assert.ok(Math.abs(distance(origin, typed.point) - 25) < 0.6)
  for (const metres of [0, -10, Number.NaN, Infinity, 'abc', 1001]) {
    const r = inferOffset(origin, { side: '北', metres })
    assert.equal(r.point, null, String(metres))
    assert.equal(r.reason, 'bad-distance')
  }
  const gcj = formatGcj(inferOffset(origin, { side: '东', metres: 20 }).point)
  assert.match(gcj, /^-?\d+\.\d{6},-?\d+\.\d{6}$/)
})

test('估计巷口不能当已知地标；同名药店都要单独点', () => {
  const scene = {
    anchorOptions: [
      { id: 'virtual-mouth', name: '估计的巷口', location: origin, arrival: 90 },
      { id: 'a', name: '某某药店', address: '甲路 1 号', location: [121.51, 31.23], arrival: 90 },
      { id: 'b', name: '某某药店', address: '乙路 2 号', location: [121.49, 31.23], arrival: null }
    ],
    mouths: [{ id: 'other', name: '不该混进来', location: [121.52, 31.23] }],
    origin: { id: 'o', name: '人民广场', address: '广场', location: origin }
  }
  const list = listAnchors(scene, [])
  assert.deepEqual(list.map(x => x.id), ['a', 'b'])
  assert.equal(list[0].arrival, 90)
  assert.equal(list[1].arrival, null)
  assert.equal(list[0].name, list[1].name)
  assert.notEqual(list[0].address, list[1].address)

  const onlyVirtual = listAnchors({
    mouths: [{ id: 'virtual-mouth', name: '估计的巷口', location: [121.505, 31.23], virtual: true }],
    origin: { id: 'o', name: '人民广场', address: '广场', location: origin }
  }, [{ id: 'near', name: '近处药店', address: '近', location: [121.502, 31.23] }])
  assert.equal(onlyVirtual.length, 1)
  assert.equal(onlyVirtual[0].role, 'landmark')
  assert.equal(onlyVirtual[0].id, 'near')

  const emptyProvided = listAnchors({
    anchorOptions: [],
    mouths: [{ id: 'm', name: '巷口大药房', address: '不该用嘴上的估计', location: [121.51, 31.23] }],
    origin: { id: 'o', name: '人民广场', address: '广场', location: origin }
  }, [{ id: 'near', name: '近处药店', address: '近', location: [121.502, 31.23] }])
  assert.equal(emptyProvided[0].id, 'near')

  const none = listAnchors({
    mouths: [{ id: 'virtual-mouth', name: '估计的巷口', location: origin }],
    origin: { id: 'o', name: '人民广场', address: '广场', location: origin }
  }, [])
  assert.equal(none.length, 1)
  assert.equal(none[0].role, 'origin')
  assert.equal(none[0].id, 'o')
})

test('换地标、新线索、撤回、排除、重来都不留推测；推测点无店名且不能导航', () => {
  let s = nextAnchorState(null, 'select', 'a')
  s = nextAnchorState(s, 'side', '东')
  s = nextAnchorState(s, 'metres', 40)
  assert.equal(s.side, '东')
  assert.equal(s.metres, 40)
  s = nextAnchorState(s, 'select', 'b')
  assert.equal(s.selectedId, 'b')
  assert.equal(s.side, null)
  assert.equal(s.metres, DEFAULT_OFFSET_M)
  for (const action of ['say', 'undo', 'exclude', 'reset']) {
    const cleared = nextAnchorState({ ...s, side: '南', selectedId: 'b' }, action)
    assert.equal(cleared.selectedId, null, action)
    assert.equal(cleared.side, null, action)
    assert.equal(cleared.open, false, action)
  }
  assert.equal(markerTitle('guess', '巷里馄饨', false), '推测点（非实测）')
  assert.equal(markerTitle('guess', '药店', true), '模拟推测点（非实测）')
  assert.equal(guessNav().href, '')
  assert.equal(landmarkNav(origin, '巷口大药房', true).href, '')
  assert.match(landmarkNav(origin, '巷口大药房', false).href, /^https:\/\/uri\.amap\.com\/navigation/)
})

test('口述对面、没招牌能识别，已有字段不被盖掉', () => {
  const c = enrichClues({ landmark: '药店', food: '馄饨' }, '馄饨摊就在药店的对面，地图没收录')
  assert.equal(c.relation, '对面')
  assert.equal(c.unlisted, true)
  assert.equal(c.foodTerm, '馄饨摊')
  assert.equal(c.landmark, '药店')
  const kept = enrichClues({ relation: '旁边', unlisted: false, foodTerm: '云吞' }, '对面，没招牌，馄饨')
  assert.equal(kept.relation, '旁边')
  assert.equal(kept.unlisted, false)
  assert.equal(kept.foodTerm, '云吞')
})

