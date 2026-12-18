import test from 'node:test'
import assert from 'node:assert/strict'
import { createAmapAdapter } from '../src/amap-adapter.js'

// 真实 JS API 2.0 的 PlaceSearch 回调形状：result.poiList.pois，location 为 LngLat 对象
test('真实 PlaceSearch 返回 poiList.pois 也能解析', async () => {
  const pois = [{ id: 'B1', name: '上海人民广场', address: '人民大道185号', location: { lng: 121.475213, lat: 31.228827 } }]
  const AMap = {
    PlaceSearch: class { search(_k, cb) { cb('complete', { info: 'OK', poiList: { pois } }) } searchNearBy(_k, _c, _r, cb) { cb('complete', { info: 'OK', poiList: { pois } }) } },
    LngLat: class { constructor(lng, lat) { this.lng = lng; this.lat = lat } }
  }
  const counter = { acquire: async () => {} }
  const a = createAmapAdapter({ AMap, counter })
  const r = await a.findPlace('人民广场', '上海')
  assert.equal(r.length, 1)
  assert.deepEqual(r[0].location, [121.475213, 31.228827])
  assert.equal((await a.searchNearby('药店', [121.47, 31.22], 500)).length, 1)
})

test('相同查询只调一次高德', async () => {
  let n = 0
  const pois = [{ id: 'B1', name: 'x', location: { lng: 1, lat: 2 } }]
  const AMap = { PlaceSearch: class { search(_k, cb) { n++; cb('complete', { poiList: { pois } }) } }, LngLat: class {} }
  const a = createAmapAdapter({ AMap, counter: { acquire: async () => {} } })
  await a.findPlace('人民广场', '上海'); await a.findPlace('人民广场', '上海')
  assert.equal(n, 1)
})
