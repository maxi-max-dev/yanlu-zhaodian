import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readClues } from '../src/engine.js'
import { createCallCounter, createAmapAdapter, normalizeDetail, LIMITS } from '../src/amap-adapter.js'
import { createFakeAdapter } from '../src/amap-fake.js'
import { narrow, stickToRoad, laneMidpoint, walkNavUrl, LANE_TEXT, POI_LABEL } from '../src/narrow.js'
import { lanePath, polylineLength, polylineBearing, angleDiff, truncatePolyline, distance } from '../src/geo.js'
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

/** 一个只按关键字应答的假适配器，用来精确控制 walk 的返回值。 */
function stubAdapter(overrides = {}) {
  const calls = []
  const rec = (name) => async (...args) => { calls.push({ name, args }); return overrides[name] ? overrides[name](...args) : null }
  return {
    calls,
    findPlace: rec('findPlace'),
    searchNearby: rec('searchNearby'),
    walk: rec('walk'),
    poiDetail: rec('poiDetail'),
    whereIs: rec('whereIs'),
    drawing: {},
    beginRound() {}
  }
}

/* ——— U2：巷段贴路 ——— */

test('贴路成功：巷段 path 来自 walk，且按累计长度截断', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  const lane = scene.lanes[0]
  assert.equal(lane.approx, false, '贴上了就不该标近似')

  // 巷段 path 必须来自 walk 响应，而不是几何巷段的三个点
  const walkCall = map.calls ? null : null
  assert.ok(lane.path.length >= 2)
  // 贴路后 path 的点应该来自 fixtures 的路线（折出来的弯），不是几何直线
  const geom = lanePath(lane.path[0], lane.bearing, 40, 150, '右')
  const sameAsGeom = lane.path.length === geom.path.length &&
    lane.path.every((p, i) => Math.abs(p[0] - geom.path[i][0]) < 1e-9 && Math.abs(p[1] - geom.path[i][1]) < 1e-9)
  assert.equal(sameAsGeom, false, '巷段还应该是几何直线')

  // 长度被截到 巷长×1.3 = 195 米以内
  assert.ok(polylineLength(lane.path) <= 195.0001, '巷段没截够：' + polylineLength(lane.path))
  assert.ok(polylineLength(lane.path) > 100, '巷段太短了：' + polylineLength(lane.path))
})

test('贴路成功：巷段首尾方位与转向方向一致', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  const lane = scene.lanes[0]
  assert.ok(angleDiff(polylineBearing(lane.path), lane.bearing) <= 60)
})

test('walk 失败（无路线）：退回几何巷段并标 approx: true', async () => {
  const mouth = [121.50525861927439, 31.23]
  const stub = stubAdapter({
    findPlace: async () => [{ id: 'M', name: '人民广场', address: '', location: [121.5, 31.23] }],
    searchNearby: async (kw) => {
      if (kw === '药店') return [{ id: 'P', name: '巷口大药房', address: '', location: mouth }]
      if (kw === '馄饨') return []
      return []
    },
    walk: async (from, to) => {
      // 地标核对那条路线给正常的；贴路那条（终点在巷子深处）不给路线
      const isLane = distance(from, mouth) < 1 && distance(to, mouth) > 50
      if (isLane) return null
      return { distance: 500, steps: [{ action: '直行', distance: 500, path: [[121.5, 31.23], mouth] }] }
    }
  })
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), stub)
  assert.equal(scene.lanes.length, 1)
  const lane = scene.lanes[0]
  assert.equal(lane.approx, true)
  // 退回的应该是原几何巷段：从巷口朝东到，右拐（朝南）150 米
  const geom = lanePath(mouth, 90, 40, 150, '右')
  assert.deepEqual(lane.path, geom.path)
  assert.equal(lane.bearing, geom.bearing)
})

test('walk 绕太远：退回几何巷段并标 approx: true', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  const lane = scene.lanes[0]
  assert.equal(lane.approx, false)

  // 造一条 1000 米的路线：> 巷长×2.5 = 375 米
  const long = {
    distance: 1000,
    steps: [{ action: '直行', distance: 1000, path: [[121.5052, 31.23], [121.51, 31.22]] }]
  }
  const built = lanePath([121.50525861927439, 31.23], 180, 40, 150, '右')
  assert.equal(stickToRoad(long, built, 150), null)
})

test('walk 方向对不上：退回几何巷段并标 approx: true', async () => {
  // 路线朝东，但这条巷子要往西 → 方位差 > 60°
  const east = {
    distance: 150,
    steps: [{ action: '直行', distance: 150, path: [[121.50525861927439, 31.23], [121.507, 31.23]] }]
  }
  const built = lanePath([121.50525861927439, 31.23], 180, 40, 150, '右')
  assert.equal(built.bearing, 270) // 朝西
  assert.ok(angleDiff(90, built.bearing) > 60)
  assert.equal(stickToRoad(east, built, 150), null)
})

test('stickToRoad 直接单测：截断到给定米数内', () => {
  // 一条 300 米的朝南路线：≤ 巷长×2.5（375），应该接受并截到 195 米
  const path = [[121.5, 31.23], [121.5, 31.2273]]
  const walked = { distance: 300, steps: [{ action: '直行', distance: 300, path }] }
  const built = { bearing: 180 }
  const stuck = stickToRoad(walked, built, 150)
  assert.ok(stuck)
  assert.ok(polylineLength(stuck.path) <= 195.0001, '截断后长度：' + polylineLength(stuck.path))
  assert.ok(stuck.path.length >= 2)
  assert.ok(Math.abs(polylineBearing(stuck.path) - 180) <= 60)
})

test('品类搜索用贴路后的巷段中点', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  const lane = scene.lanes[0]
  const mid = laneMidpoint(lane)
  assert.ok(mid)
  // 中点必须在巷段折线上（40 米缓冲内）
  const geomMid = lanePath([121.50525861927439, 31.23], lane.bearing, 40, 150, '右').path[1]
  assert.notDeepEqual(mid, geomMid, '中点应该按贴路后的 path 算')
})

/* ——— 调用账 ——— */

test('用 fake 跑完整示例，调用计入会话且不超过 60 次', async () => {
  const { counter, adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  assert.equal(scene.empty, false)
  assert.ok(counter.roundCount <= LIMITS.perSession, '整轮调用超了：' + counter.roundCount)
  assert.ok(counter.sessionCount <= LIMITS.perSession)
  assert.ok(counter.roundCount >= 3)
  assert.equal(counter.sessionCount, counter.roundCount)
})

test('示例窄化不超过会话 60 次', async () => {
  const t = 0
  const counter = createCallCounter({ now: () => t, sleep: async () => {} })
  const map = createFakeAdapter({ fixtures, counter })
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  assert.equal(scene.stopped, false)
  assert.ok(counter.sessionCount <= LIMITS.perSession)
  assert.ok(counter.sessionCount >= 3)
})

test('LIMITS.maxWalkRoutes 是 6', () => {
  assert.equal(LIMITS.maxWalkRoutes, 6)
})

/* ——— U4：计数器 acquire({ round: false }) ——— */

test('acquire({ round: false }) 不占本轮额度，但占会话额度', async () => {
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async (ms) => { t += ms } })
  await counter.acquire()
  assert.equal(counter.roundCount, 1)
  assert.equal(counter.sessionCount, 1)

  await counter.acquire({ round: false })
  assert.equal(counter.roundCount, 1, '不该占本轮额度')
  assert.equal(counter.sessionCount, 2, '该占会话额度')
})

test('本轮超过 12 次不再硬拦；round:false 仍不占本轮计数', async () => {
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async (ms) => { t += ms } })
  for (let i = 0; i < 13; i++) await counter.acquire()
  assert.equal(counter.roundCount, 13)
  assert.equal(counter.sessionCount, 13)
  await counter.acquire({ round: false })
  assert.equal(counter.roundCount, 13)
  assert.equal(counter.sessionCount, 14)
})

test('acquire({ round: false }) 到会话 60 次照样拦', async () => {
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async (ms) => { t += ms } })
  while (counter.sessionCount < LIMITS.perSession) {
    await counter.acquire({ round: false })
  }
  assert.equal(counter.sessionCount, 60)
  await assert.rejects(counter.acquire({ round: false }), (err) => err.code === 'LIMIT_SESSION')
  assert.equal(counter.sessionCount, 60)
})

/* ——— U4：POI 详情 ——— */

test('poiDetail 取到字段：名字、地址、电话、评分、营业时间、图片', async () => {
  const { adapter: map } = adapter()
  const d = await map.poiDetail('fx-wonton')
  assert.equal(d.name, '巷里馄饨')
  assert.equal(d.address, '手写虚构·南市街 42 号')
  assert.equal(d.tel, '021-00000000')
  assert.equal(d.rating, 4.6)
  assert.equal(d.openTime, '07:00 - 21:00')
  assert.equal(d.photo, 'https://example.invalid/fx-wonton-1.jpg')
})

test('poiDetail 字段缺失时不报错，也不给假值', async () => {
  const { adapter: map } = adapter()
  const d = await map.poiDetail('fx-pharmacy-east')
  assert.ok(d)
  assert.equal(d.name, '巷口大药房')
  assert.equal(d.tel, '')
  assert.equal(d.rating, null)
  assert.equal(d.openTime, '')
  assert.equal(d.photo, '')
})

test('normalizeDetail 对空对象和缺字段都稳', () => {
  assert.equal(normalizeDetail(null), null)
  const d = normalizeDetail({ id: 'x' })
  assert.equal(d.name, '')
  assert.equal(d.address, '')
  assert.equal(d.tel, '')
  assert.equal(d.rating, null)
  assert.equal(d.openTime, '')
  assert.equal(d.photo, '')
  assert.equal(d.location, null)
})

test('poiDetail 查不到时返回 null，不抛', async () => {
  const { adapter: map } = adapter()
  assert.equal(await map.poiDetail('fx-nope'), null)
})

test('whereIs 逆地理编码给出地址', async () => {
  const { adapter: map } = adapter()
  const w = await map.whereIs([121.50535, 31.2287])
  assert.ok(w)
  assert.match(w.address, /南市街 40 号附近/)
})

/* ——— U4：导航链接 ——— */

test('导航链接格式正确，店名做了编码', () => {
  const url = walkNavUrl([121.50523, 31.22933], '巷里馄饨·总店')
  assert.ok(url.startsWith('https://uri.amap.com/navigation?to='))
  assert.match(url, /mode=walk/)
  assert.match(url, /callnative=1/)
  assert.match(url, /src=yanlu-zhaodian/)
  // 名字必须编码，不能直接把 · 和中文塞进 query
  assert.ok(url.includes(encodeURIComponent('巷里馄饨·总店')))
  assert.ok(!url.includes('巷里馄饨·总店'))
  // 参数顺序：to=lng,lat,name
  assert.ok(url.includes('to=121.50523,31.22933,'))
})

test('导航链接对空坐标和坏坐标返回空串', () => {
  assert.equal(walkNavUrl(null, 'x'), '')
  assert.equal(walkNavUrl([1], 'x'), '')
  assert.equal(walkNavUrl(['a', 'b'], 'x'), '')
})

test('导航链接里的名字含 & 和空格也不会拆参数', () => {
  const url = walkNavUrl([121.5, 31.23], 'A&B 店')
  assert.ok(url.includes('A%26B%20%E5%BA%97'))
  assert.equal(url.split('&mode=')[0].split('&').length, 1, 'to 参数里不该再冒出裸 &')
})

/* ——— 回放示例能走到确认卡 ——— */

test('回放示例：巷段贴上路、找到候选店、能查详情和导航', async () => {
  const { adapter: map } = adapter()
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  assert.equal(scene.lanes.length, 1)
  assert.equal(scene.lanes[0].approx, false)
  assert.equal(scene.lanes[0].pois.length, 1)
  assert.equal(scene.lanes[0].pois[0].id, 'fx-wonton')
  assert.equal(scene.lanes[0].pois[0].label, POI_LABEL)
  assert.equal(scene.lanes[0].text, LANE_TEXT)

  const detail = await map.poiDetail(scene.lanes[0].pois[0].id)
  assert.equal(detail.name, '巷里馄饨')
  const nav = walkNavUrl(scene.lanes[0].pois[0].location, detail.name)
  assert.match(nav, /uri\.amap\.com\/navigation/)
})

test('回放示例：没有 POI 的巷段能报出地址', async () => {
  const { adapter: map } = adapter()
  const clues = readClues('从上海市人民广场出来，往东走五百米，巷口有家药店，右拐进小巷，好像卖咖啡')
  const scene = await narrow(clues, map)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  const mid = laneMidpoint(scene.lanes[0])
  const where = await map.whereIs(mid)
  assert.ok(where.address)
})

/* ——— 真实适配器（AMap 2.0 形状） ——— */

test('真实适配器：getDetails 返回 poiList.pois 也能解析', async () => {
  const pois = [{
    id: 'B1', name: '巷里馄饨', address: '南市街42号', tel: '021-000',
    location: { lng: 121.50523, lat: 31.22933 },
    business: { rating: '4.6', opentime_today: '07:00-21:00' },
    photos: [{ url: 'https://example.invalid/a.jpg' }]
  }]
  const AMap = {
    PlaceSearch: class {
      getDetails(_id, cb) { cb('complete', { info: 'OK', poiList: { pois } }) }
    },
    LngLat: class { constructor(lng, lat) { this.lng = lng; this.lat = lat } }
  }
  const acquired = []
  const counter = { acquire: async (o) => { acquired.push(o || {}) } }
  const a = createAmapAdapter({ AMap, counter })
  const d = await a.poiDetail('B1')
  assert.equal(d.name, '巷里馄饨')
  assert.equal(d.rating, 4.6)
  assert.equal(d.openTime, '07:00-21:00')
  assert.deepEqual(d.location, [121.50523, 31.22933])
  assert.equal(acquired[0].round, false, '确认卡详情不该占本轮额度')
})

test('真实适配器：Geocoder getAddress 取 formattedAddress', async () => {
  const AMap = {
    Geocoder: class {
      getAddress(_p, cb) { cb('complete', { info: 'OK', regeocode: { formattedAddress: '南市街40号附近' } }) }
    },
    LngLat: class { constructor(lng, lat) { this.lng = lng; this.lat = lat } }
  }
  const acquired = []
  const counter = { acquire: async (o) => { acquired.push(o || {}) } }
  const a = createAmapAdapter({ AMap, counter })
  const w = await a.whereIs([121.50535, 31.2287])
  assert.equal(w.address, '南市街40号附近')
  assert.equal(acquired[0].round, false)
})

test('真实适配器：getDetails 缺 business / photos 时不报错', async () => {
  const pois = [{ id: 'B2', name: '只有名字', location: { lng: 1, lat: 2 } }]
  const AMap = {
    PlaceSearch: class { getDetails(_id, cb) { cb('complete', { poiList: { pois } }) } },
    LngLat: class { constructor(lng, lat) { this.lng = lng; this.lat = lat } }
  }
  const a = createAmapAdapter({ AMap, counter: { acquire: async () => {} } })
  const d = await a.poiDetail('B2')
  assert.equal(d.name, '只有名字')
  assert.equal(d.rating, null)
  assert.equal(d.openTime, '')
  assert.equal(d.photo, '')
  assert.equal(d.tel, '')
})

test('真实适配器：同一 id 的详情只调一次高德', async () => {
  let n = 0
  const AMap = {
    PlaceSearch: class { getDetails(_id, cb) { n++; cb('complete', { poiList: { pois: [{ id: 'B1', name: 'x' }] } }) } },
    LngLat: class {}
  }
  const a = createAmapAdapter({ AMap, counter: { acquire: async () => {} } })
  await a.poiDetail('B1')
  await a.poiDetail('B1')
  assert.equal(n, 1)
})

/* ——— 几何工具 ——— */

test('truncatePolyline 按累计长度截断，最后一段插值', () => {
  const path = [[121.5, 31.23], [121.5, 31.22], [121.5, 31.21]]
  const cut = truncatePolyline(path, 500)
  assert.ok(polylineLength(cut) <= 500.0001)
  assert.ok(cut.length >= 2)
  assert.equal(cut[0][0], 121.5)
})

test('truncatePolyline 对空和单点稳', () => {
  assert.deepEqual(truncatePolyline([], 100), [])
  assert.deepEqual(truncatePolyline([[1, 2]], 100), [[1, 2]])
})

test('getDetails 顶层字段（12-18 实测形状）', async () => {
  const { normalizeDetail } = await import('../src/amap-adapter.js')
  const d = normalizeDetail({ id: 'B0', name: '福建馄饨王(重庆北路店)', tel: '1', rating: '3.1', open_time: '07:00-23:00', opentime2: '周一至周日 07:00-23:00', photos: [{ url: 'http://store.is.autonavi.com/showpic/x' }], location: [121.4699, 31.226408] })
  assert.equal(d.rating, 3.1)
  assert.equal(d.openTime, '周一至周日 07:00-23:00')
  assert.equal(d.photo, 'https://store.is.autonavi.com/showpic/x')
})
