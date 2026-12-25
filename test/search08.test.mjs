import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readClues } from '../src/engine.js'
import { createCallCounter } from '../src/amap-adapter.js'
import { createFakeAdapter } from '../src/amap-fake.js'
import { narrow, applyExclusions, EMPTY_MESSAGE, POI_LABEL, WIDE_LABEL } from '../src/narrow.js'
import { destination, distance } from '../src/geo.js'
import { REPLAY_EXAMPLE as EXAMPLE } from '../examples.js'

const O = [121.47, 31.23]
const at = (deg, m) => destination(O, deg, m)
const poi = (id, name, location, address = '') => ({ id, name, address, location })

function mapOf(nearby, { walk, places, page = Infinity } = {}) {
  const calls = []
  return {
    calls,
    async findPlace(name) {
      calls.push(['place', name])
      return places || [poi('o', name, O, '市中心')]
    },
    async searchNearby(k, c, r) {
      calls.push(['near', k])
      return (nearby[k] || [])
        .filter(p => p.location && distance(c, p.location) <= r + 1)
        .sort((a, b) => distance(c, a.location) - distance(c, b.location))
        .slice(0, page)
    },
    async walk(a, b) {
      calls.push(['walk'])
      if (walk) return walk(a, b)
      const d = distance(a, b) * 1.25
      return { distance: d, steps: [{ distance: d, path: [a, b] }] }
    }
  }
}

function clues(over = {}) {
  return {
    origin: '人民广场',
    city: '上海',
    direction: '东',
    meters: 500,
    turn: '右',
    landmark: '药店',
    food: '面馆',
    foodTerm: null,
    relation: null,
    unlisted: false,
    ...over
  }
}

test('细分类优先，大类只作弱补充', async () => {
  const mouth = at(90, 400)
  const map = mapOf({
    药店: [poi('ph', '街角药店', mouth, '无门牌')],
    牛肉面: [
      poi('fine', '张记牛肉面', destination(mouth, 180, 12)),
      poi('soft', '巷口牛肉面', destination(mouth, 90, 45)),
      poi('far', '远牛肉面', destination(mouth, 90, 90))
    ],
    面馆: [
      poi('broad', '老王面馆', destination(mouth, 180, 8)),
      poi('fine', '张记牛肉面', destination(mouth, 180, 12)),
      poi('soft', '巷口牛肉面', destination(mouth, 90, 45))
    ]
  })
  const scene = await narrow(clues({ food: '面馆', foodTerm: '牛肉面' }), map)
  const ids = scene.lanes[0].pois.map(p => p.id)
  assert.equal(ids[0], 'fine')
  assert.ok(ids.includes('soft'))
  assert.ok(!ids.includes('far'))
  assert.equal(scene.lanes[0].pois[0].label, POI_LABEL)
  const broad = scene.lanes[0].pois.find(p => p.id === 'broad')
  assert.ok(broad)
  assert.equal(broad.label, WIDE_LABEL)
  const near = map.calls.filter(c => c[0] === 'near').map(c => c[1])
  assert.deepEqual(near, ['药店', '牛肉面', '面馆'])
})

test('同名地标只给锚点，不自动认定', async () => {
  const map = mapOf({
    药店: [
      poi('a', '益丰大药房', at(90, 400), '东街'),
      poi('b', '益丰大药房', at(80, 410), '东街二')
    ]
  })
  const scene = await narrow(clues({ food: '馄饨', foodTerm: null }), map)
  assert.equal(scene.ask, null)
  assert.deepEqual(scene.lanes, [])
  assert.deepEqual(scene.anchorOptions.map(a => a.id).sort(), ['a', 'b'])
  assert.ok(scene.anchorOptions.every(a => a.arrival == null || Number.isFinite(a.arrival)))
  assert.ok(!scene.anchorOptions.some(a => a.id === 'virtual-mouth'))
  assert.ok(!map.calls.some(c => c[1] === '馄饨'))
})

test('距离对不上的真实地标待确认，不用虚构巷口当锚点', async () => {
  const spot = at(90, 523 / 1.25)
  const map = mapOf({
    药店: [poi('ph', '益丰大药房', spot, '')],
    馄饨: [poi('w', '别家馄饨', destination(spot, 180, 20))]
  }, {
    walk(a, b) {
      const d = Math.abs(distance(a, b) - distance(O, spot)) < 2 ? 523 : distance(a, b) * 1.25
      return { distance: d, steps: [{ distance: d, path: [a, b] }] }
    }
  })
  const scene = await narrow(clues({ meters: 400, food: '馄饨' }), map)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.equal(scene.anchorOptions.length, 1)
  assert.equal(scene.anchorOptions[0].id, 'ph')
  assert.equal(scene.anchorOptions[0].address, '')
  assert.ok(Number.isFinite(scene.anchorOptions[0].arrival))
  assert.ok(scene.mouths.some(m => m.id === 'virtual-mouth'))
  assert.ok(!scene.anchorOptions.some(a => a.id === 'virtual-mouth' || a.name === '别家馄饨'))
})

test('无门牌的真实地标仍可点选，不编门牌', async () => {
  const map = mapOf({
    药店: [poi('ph', '无门牌药店', at(90, 300), '')]
  })
  const scene = await narrow(clues({
    direction: null, meters: null, turn: null, food: null, relation: '对面'
  }), map)
  assert.equal(scene.ask, null)
  assert.equal(scene.relation, '对面')
  assert.deepEqual(scene.lanes, [])
  assert.equal(scene.sector, null)
  assert.equal(scene.band, null)
  assert.equal(scene.anchorOptions.length, 1)
  assert.equal(scene.anchorOptions[0].address, '')
  assert.equal(scene.anchorOptions[0].arrival, null)
  assert.equal(scene.origin.id, 'o')
})

test('起点加城市，只说药店对面就列附近药店', async () => {
  const map = mapOf({
    药店: [poi('p1', '东药店', at(90, 200)), poi('p2', '北药店', at(0, 260))],
    面馆: [poi('noodle', '对面那碗面', at(90, 210))]
  })
  const scene = await narrow(clues({
    direction: null, meters: null, turn: null, food: '面馆', foodTerm: '牛肉面', relation: '对面'
  }), map)
  assert.equal(scene.ask, null)
  assert.deepEqual(scene.lanes, [])
  assert.deepEqual(scene.anchorOptions.map(a => a.id).sort(), ['p1', 'p2'])
  assert.ok(!scene.anchorOptions.some(a => a.id === 'noodle'))
  assert.deepEqual(map.calls.filter(c => c[0] === 'near').map(c => c[1]), ['药店'])
})

test('未收录只留巷段或起点，不用别家顶上', async () => {
  const mouth = at(90, 400)
  const map = mapOf({
    馄饨: [poi('w', '别家馄饨', destination(mouth, 180, 15))]
  })
  const scene = await narrow(clues({
    landmark: null, food: '馄饨', foodTerm: '鲜肉馄饨', unlisted: true
  }), map)
  assert.equal(scene.unlisted, true)
  assert.equal(scene.ask, null)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.ok(!map.calls.some(c => c[1] === '馄饨' || c[1] === '鲜肉馄饨'))

  const lost = await narrow(clues({
    direction: null, meters: null, turn: null, landmark: null, food: '馄饨', unlisted: true
  }), mapOf({ 面馆: [poi('n', '北面的店', at(0, 300))] }))
  assert.equal(lost.ask, null)
  assert.deepEqual(lost.lanes, [])
  assert.equal(lost.sector, null)
  assert.ok(lost.origin && lost.origin.location)
  assert.doesNotMatch(lost.message || '', /方向/)
})

test('虚构标志对不上时不给店名，锚点不含估计巷口', async () => {
  const map = mapOf({
    馄饨: [poi('w', '最近的馄饨', at(90, 400))]
  })
  const scene = await narrow(clues({ landmark: '药店', food: '馄饨' }), map)
  assert.equal(scene.empty, false)
  assert.equal(scene.lanes.length, 1)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.match(scene.lanes[0].note, /药店/)
  assert.deepEqual(scene.anchorOptions, [])
  assert.ok(!scene.anchorOptions.some(a => a.id === 'virtual-mouth'))
})

test('高德调用失败不算没搜到，也不重试', async () => {
  let near = 0
  const map = {
    async findPlace() { return [poi('o', '人民广场', O)] },
    async searchNearby() {
      near += 1
      throw new Error('amap down')
    },
    async walk() { throw new Error('不应再走') }
  }
  const scene = await narrow(clues({ relation: '旁边', direction: null, meters: null, turn: null }), map)
  assert.equal(scene.stopped, true)
  assert.equal(scene.empty, false)
  assert.equal(scene.message, 'amap down')
  assert.notEqual(scene.message, EMPTY_MESSAGE)
  assert.equal(near, 1)
})

test('普通路径仍找到示例店；没有方向不画北', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../fixtures/replay.json', import.meta.url), 'utf8'))
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async ms => { t += ms } })
  const map = createFakeAdapter({ fixtures, counter })
  const scene = await narrow(readClues(EXAMPLE.lines.join('。')), map)
  assert.equal(scene.lanes.length, 1)
  assert.equal(scene.lanes[0].pois.length, 1)
  assert.equal(scene.lanes[0].pois[0].id, 'fx-wonton')
  assert.equal(scene.lanes[0].pois[0].label, POI_LABEL)
  assert.ok(scene.anchorOptions.some(a => a.id === 'fx-pharmacy-east'))
  assert.ok(!scene.anchorOptions.some(a => a.id === 'virtual-mouth'))
  assert.equal(scene.stopped, false)

  const plain = mapOf({ 面馆: [poi('n', '北面的店', at(0, 300))] })
  const held = await narrow(clues({
    direction: null, meters: 400, turn: null, landmark: null, food: '面馆'
  }), plain)
  assert.equal(held.ask && held.ask.field, 'direction')
  assert.equal(held.sector, null)
  assert.deepEqual(held.lanes, [])
})

test('查不到店也留下可核对的地标；排除后不留错误锚点', async () => {
  const fixtures = JSON.parse(await readFile(new URL('../fixtures/replay.json', import.meta.url), 'utf8'))
  let t = 0
  const counter = createCallCounter({ now: () => t, sleep: async ms => { t += ms } })
  const map = createFakeAdapter({ fixtures, counter })
  const scene = await narrow(readClues('从上海市人民广场出来，往东走五百米，巷口有家药店，右拐进小巷，好像卖咖啡'), map)
  assert.deepEqual(scene.lanes[0].pois, [])
  assert.ok(scene.anchorOptions.some(a => a.id === 'fx-pharmacy-east'))
  const next = applyExclusions(scene, ['fx-pharmacy-east'])
  assert.ok(!next.anchorOptions.some(a => a.id === 'fx-pharmacy-east'))
  assert.ok(!next.mouths.some(m => m.id === 'fx-pharmacy-east'))
})

test('密集区第二页改到估计位置搜，远处地标不会被近处挤掉', async () => {
  const crowd = Array.from({ length: 25 }, (_, i) => poi('c' + i, '近药店', at((i * 13) % 360, 80 + i)))
  const far = poi('far', '远处药店', at(90, 480))
  const map = mapOf({ 药店: [...crowd, far] }, { page: 25 })
  const scene = await narrow(clues({ meters: 600, turn: null, food: null }), map)
  assert.ok(scene.mouths.some(m => m.id === 'far'))
  assert.equal(map.calls.filter(c => c[0] === 'near').length, 2)
})

test('“多”放宽步行上界，改口或说忘了要清掉', async () => {
  assert.equal(readClues('一公里多').moreMeters,true)
  assert.equal(readClues('五百多米，不对，是三百米').moreMeters,false)
  assert.equal(readClues('一公里多，距离忘了').moreMeters,false)
  const s = await narrow(clues({meters:1000,moreMeters:true,landmark:null}),mapOf({}),{skips:{landmark:true}})
  assert.ok(s.band.outer > 1150)
  assert.equal(s.band.inner,600)
})

test('忘了方向，有具体食物和距离则只列一圈里的同名候选，不编巷段', async () => {
  const map = mapOf({ 牛肉面: [poi('a', '西街牛肉面', at(270, 420)), poi('b', '很近牛肉面', at(0, 15)),poi('c', '快餐',at(40,400))] })
  const scene = await narrow(clues({foodTerm:'牛肉面', landmark:null,direction:null,turn:null}),map,{skips:{direction:true,landmark:true}})
  assert.equal(scene.band.half,180)
  assert.equal(scene.sector,null)
  assert.deepEqual(scene.lanes[0].path,[])
  assert.deepEqual(scene.lanes[0].pois.map(p=>p.id),['a'])
  assert.equal(scene.lanes[0].pois[0].label,WIDE_LABEL)
  assert.deepEqual(applyExclusions(scene,['a']).lanes,[])
  assert.deepEqual(map.calls.map(x=>x[0]),['place','near'])
})

test('虚拟巷口附近，原词在店名中出现优先于仅在搜索结果中返回',async()=>{
  const map = mapOf({抄手:[poi('a','餐厅',at(90,400)),poi('b','老街抄手',at(85,475))]})
  const scene=await narrow(clues({landmark:null,foodTerm:'抄手',food:'馄饨'}),map,{skips:{landmark:true}})
  assert.equal(scene.lanes[0].pois[0].id,'b')
  assert.equal(scene.lanes[0].pois[0].label,WIDE_LABEL)
})

test('多个路段返回同一地点只显示一次，排除前一段后仍可看到后一段', () => {
  const p = poi('x','店',O)
  const s = {lanes:[{id:'a',pois:[p]},{id:'b',pois:[p]}]}
  assert.deepEqual(applyExclusions(s,[]).lanes.map(l=>l.pois.length),[1,0])
  assert.deepEqual(applyExclusions(s,['a']).lanes.map(l=>l.pois.length),[1])
  assert.deepEqual(applyExclusions(s,['x']).lanes.map(l=>l.pois.length),[0,0])
})
