import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startApp } from '../src/app.js'
import { createFakeAdapter } from '../src/amap-fake.js'
import { createCallCounter } from '../src/amap-adapter.js'
import { readClues } from '../src/engine.js'
import { narrow, laneMidpoint } from '../src/narrow.js'
import { distance } from '../src/geo.js'

const fixtures = JSON.parse(readFileSync(new URL('../fixtures/replay.json', import.meta.url), 'utf8'))
const WEST = '从上海市人民广场出来，往西走五百米，巷口有家药店，右拐，卖馄饨'
const CORRECT = '改口，往西走七百米'
const CLOSE = '改口，往西走510米'
const COFFEE = '从上海市人民广场出来，往东走五百米，巷口有家药店，右拐进小巷，好像卖咖啡'
const LANDMARK = '从上海市人民广场出来，往东走五百米，馄饨摊就在药店的对面，地图没收录'
const PHARMACY = [121.50525861927439, 31.23]

// app.js 的会话状态是模块级的。默认测试并发会串台，这里把本文件的用例排成一队。
let gate = Promise.resolve()
function alone(name, fn) {
  test(name, () => {
    const run = gate.then(() => fn())
    gate = run.then(() => {}, () => {})
    return run
  })
}

function fastCounter() {
  return createCallCounter({ sleep: async () => {}, now: () => 1e15 })
}

function makeDoc() {
  const byId = new Map()
  const win = {
    devicePixelRatio: 1,
    innerHeight: 800,
    AMAP_CONFIG: {},
    listeners: {},
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
    SpeechRecognition: null
  }
  function createElement(tag) {
    const el = {
      tag,
      _id: '',
      className: '',
      _text: '',
      children: [],
      hidden: false,
      value: '',
      placeholder: '',
      type: '',
      href: '',
      rows: 0,
      inputMode: '',
      style: {},
      attrs: {},
      listeners: {},
      ownerDocument: null,
      width: 0,
      height: 0,
      scrollTop: 0,
      append(...nodes) {
        for (const n of nodes) {
          if (n == null) continue
          n.parent = el
          el.children.push(n)
        }
      },
      prepend(n) {
        n.parent = el
        el.children.unshift(n)
      },
      appendChild(n) { el.append(n); return n },
      setAttribute(k, v) { el.attrs[k] = String(v) },
      addEventListener(type, fn) { (el.listeners[type] ||= []).push(fn) },
      dispatch(type, extra = {}) {
        const ev = { preventDefault() {}, target: el, currentTarget: el, ...extra }
        for (const fn of el.listeners[type] || []) fn(ev)
      },
      click() { el.dispatch('click') },
      focus() { doc.activeElement = el },
      getBoundingClientRect() {
        return { width: 800, height: 640, top: 360, left: 0, right: 800, bottom: 1000, x: 0, y: 360 }
      },
      getContext() {
        const ctx = new Proxy({}, {
          get(_t, prop) {
            if (prop === 'measureText') return () => ({ width: 12 })
            return () => {}
          },
          set() { return true }
        })
        return ctx
      }
    }
    Object.defineProperty(el, 'id', {
      get() { return el._id },
      set(v) { el._id = v; if (v) byId.set(v, el) }
    })
    Object.defineProperty(el, 'textContent', {
      get() {
        if (el.children.length) return el.children.map(c => c.textContent).join('')
        return el._text
      },
      set(v) {
        el._text = v == null ? '' : String(v)
        el.children.length = 0
      }
    })
    el.ownerDocument = null
    return el
  }
  const doc = {
    activeElement: null,
    body: null,
    head: null,
    defaultView: win,
    createElement,
    getElementById(id) { return byId.get(id) || null },
    querySelector(sel) {
      if (sel === '.ticket') {
        for (const el of byId.values()) if (String(el.className).split(/\s+/).includes('ticket')) return el
      }
      return null
    },
    createRange() { return { selectNodeContents() {}, setStart() {} } }
  }
  doc.body = createElement('body')
  doc.head = createElement('head')
  win.document = doc
  const ids = ['prompt', 'log', 'results', 'chips', 'say-form', 'say', 'status', 'caption', 'call-count', 'mode-flag', 'mic', 'mic-note', 'demo', 'replay', 'amap', 'undo', 'correct', 'reset', 'anchor-demo']
  for (const id of ids) {
    const tag = id === 'say-form' ? 'form' : id === 'say' ? 'textarea' : id === 'replay' ? 'canvas' : id === 'log' ? 'ol' : 'div'
    const el = createElement(tag)
    el.id = id
    el.ownerDocument = doc
    doc.body.append(el)
  }
  const ticket = createElement('section')
  ticket.className = 'ticket'
  ticket.id = 'ticket'
  ticket.ownerDocument = doc
  doc.body.append(ticket)
  return { doc, win }
}

function walk(el, fn) {
  if (!el || typeof el !== 'object') return
  fn(el)
  for (const child of el.children || []) walk(child, fn)
}

function findButton(root, text) {
  let found = null
  walk(root, (el) => {
    if (found || el.tag !== 'button') return
    if ((el.textContent || '').trim() === text) found = el
  })
  return found
}

function navHrefs(root) {
  const out = []
  walk(root, (el) => {
    if (el.tag === 'a' && String(el.className).split(/\s+/).includes('card-nav') && el.href) out.push(el.href)
  })
  return out
}

function navPoint(href) {
  const m = String(href).match(/[?&]to=([0-9.+-]+),([0-9.+-]+),/)
  if (!m) return null
  return [Number(m[1]), Number(m[2])]
}

function pageText(root) {
  return root.textContent || ''
}

async function waitFor(fn, label, ms = 4000) {
  const start = Date.now()
  let last = null
  while (Date.now() - start < ms) {
    try {
      const value = fn()
      if (value) return value
    } catch (e) { last = e }
    await new Promise(r => setTimeout(r, 20))
  }
  throw new Error((label || '超时') + (last ? '：' + last.message : ''))
}

function holdQueue() {
  const queue = []
  return {
    queue,
    push(point) {
      return new Promise((resolve, reject) => {
        queue.push({ point: point ? [Number(point[0]), Number(point[1])] : null, resolve, reject })
      })
    }
  }
}

async function boot(hooks = {}) {
  const { doc, win } = makeDoc()
  if (hooks.speech) {
    win.SpeechRecognition = class {
      start() { win.SpeechRecognition.active = this }
      stop() { if (!hooks.deferSpeechEnd && this.onend) this.onend() }
    }
  }
  const counter = fastCounter()
  const inner = createFakeAdapter({ fixtures, counter })
  let finds = 0
  const whereHolds = hooks.whereHolds || null
  const detailHolds = hooks.detailHolds || null
  const adapter = {
    findPlace: (...args) => {
      finds += 1
      return hooks.findPlace ? hooks.findPlace(inner, ...args) : inner.findPlace(...args)
    },
    searchNearby: (...args) => hooks.searchNearby ? hooks.searchNearby(inner, ...args) : inner.searchNearby(...args),
    walk: (...args) => inner.walk(...args),
    poiDetail: (id) => detailHolds ? detailHolds.push(id) : inner.poiDetail(id),
    whereIs: (point) => whereHolds ? whereHolds.push(point) : inner.whereIs(point),
    drawing: inner.drawing,
    beginRound: () => inner.beginRound()
  }
  await startApp(doc, { win, live: hooks.live ?? true, adapter, counter })
  return {
    doc,
    win,
    results: doc.getElementById('results'),
    status: doc.getElementById('status'),
    prompt: doc.getElementById('prompt'),
    input: doc.getElementById('say'),
    form: doc.getElementById('say-form'),
    finds: () => finds,
    async say(text) {
      const before = finds
      this.input.value = text
      this.form.dispatch('submit')
      await waitFor(() => finds > before && this.status.textContent !== '正在对地图…', '口述没有算完')
    },
    async draft(text) {
      const before = finds
      this.input.value = text
      this.input.dispatch('input')
      await waitFor(() => finds > before && this.status.textContent !== '正在对地图…', '草稿没有算完')
    }
  }
}

async function probeLanes(correction = CORRECT) {
  const map = createFakeAdapter({ fixtures, counter: fastCounter() })
  const first = await narrow(readClues(WEST), map)
  const second = await narrow(readClues(WEST + '。' + correction), map)
  const laneA = first.lanes[0]
  const laneB = second.lanes[0]
  return {
    idA: laneA.id,
    idB: laneB.id,
    midA: laneMidpoint(laneA),
    midB: laneMidpoint(laneB)
  }
}

alone('五百米改口七百米：同一虚拟巷 id，迟到的逆地理不能把导航带回旧点（约 160 米）', async () => {
  const lanes = await probeLanes()
  assert.equal(lanes.idA, lanes.idB)
  const shift = distance(lanes.midA, lanes.midB)
  assert.ok(Math.abs(shift - 160) < 5, '这段复现应当偏约 160 米，实际 ' + shift)

  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  const where = findButton(app.results, '这段在哪')
  assert.ok(where, '五百米虚拟巷应有「这段在哪」')
  where.click()
  await waitFor(() => whereHolds.queue.length === 1 && pageText(app.results).includes('正在查'), '第一段地址请求没有发出')
  await app.say(CORRECT)
  assert.ok(findButton(app.results, '这段在哪'), '七百米仍是未确认巷段')
  whereHolds.queue[0].resolve({ address: '旧回填·五百米', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 40))
  for (const href of navHrefs(app.results)) {
    const point = navPoint(href)
    assert.ok(point, href)
    assert.ok(distance(point, lanes.midB) < 20, '导航应落在七百米巷段，而不是旧回填')
    assert.ok(distance(point, lanes.midA) > 100)
  }
  assert.equal(pageText(app.results).includes('旧回填·五百米'), false)

  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 2, '新巷段没有重新查地址')
  whereHolds.queue[1].resolve({ address: '新巷·七百米', location: whereHolds.queue[1].point })
  await waitFor(() => pageText(app.results).includes('新巷·七百米'), '新地址没有显示')
  const hrefs = navHrefs(app.results)
  assert.equal(hrefs.length, 1)
  const point = navPoint(hrefs[0])
  assert.ok(distance(point, lanes.midB) < 20)
  assert.ok(Math.abs(distance(point, lanes.midA) - shift) < 5)
})

alone('同一巷段 id 的两次逆地理乱序返回，后点的位置留下来', async () => {
  const lanes = await probeLanes()
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '旧请求没发出')
  await app.say(CORRECT)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 2, '新请求没发出')
  whereHolds.queue[1].resolve({ address: '新巷·七百米', location: whereHolds.queue[1].point })
  await waitFor(() => pageText(app.results).includes('新巷·七百米'), '新地址没出现')
  whereHolds.queue[0].resolve({ address: '旧回填·五百米', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pageText(app.results).includes('旧回填·五百米'), false)
  assert.equal(pageText(app.results).includes('新巷·七百米'), true)
  const point = navPoint(navHrefs(app.results)[0])
  assert.ok(distance(point, lanes.midB) < 20)
  assert.ok(distance(point, lanes.midA) > 100)
})

alone('同一 POI id 的详情乱序返回，导航留在当前场景的店', async () => {
  const detailHolds = holdQueue()
  const shops = []
  const wide = '从上海市人民广场出来，往西走五百米，巷口记不清了，右拐，卖馄饨'
  const app = await boot({
    detailHolds,
    async searchNearby(inner, keyword, center) {
      if (keyword === '馄饨') {
        const loc = [Number(center[0]), Number(center[1])]
        shops.push(loc)
        return [{ id: 'same-shop', name: '巷里馄饨', address: '跟场景走', location: loc, type: '餐饮服务;小吃' }]
      }
      return inner.searchNearby(keyword, center)
    }
  })
  await app.say(wide)
  const firstYes = findButton(app.results, '就是这家')
  assert.ok(firstYes, '五百米场景应有候选店')
  const oldAt = shops[shops.length - 1]
  firstYes.click()
  await waitFor(() => detailHolds.queue.length === 1, '旧详情没发出')
  await app.say(CORRECT)
  const secondYes = findButton(app.results, '就是这家')
  assert.ok(secondYes, '七百米场景应仍有同一 id 的店')
  const newAt = shops[shops.length - 1]
  assert.ok(distance(oldAt, newAt) > 100)
  secondYes.click()
  await waitFor(() => detailHolds.queue.length === 2, '新详情没发出')
  detailHolds.queue[1].resolve({
    id: 'same-shop', name: '巷里馄饨', address: '七百米这家', location: newAt, tel: ''
  })
  await waitFor(() => pageText(app.results).includes('七百米这家'), '新详情没出现')
  detailHolds.queue[0].resolve({
    id: 'same-shop', name: '巷里馄饨', address: '五百米旧详情', location: oldAt, tel: '021-000'
  })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pageText(app.results).includes('五百米旧详情'), false)
  assert.equal(pageText(app.results).includes('七百米这家'), true)
  const point = navPoint(navHrefs(app.results)[0])
  assert.ok(distance(point, newAt) < 20)
  assert.ok(distance(point, oldAt) > 100)
})

alone('重来之后，旧的地址回填不能再贴上新场景', async () => {
  const lanes = await probeLanes()
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '请求没发出')
  app.doc.getElementById('reset').click()
  await waitFor(() => app.prompt.textContent === '从哪里出来的？', '重来没有清空')
  await app.say(WEST + '，' + CORRECT)
  whereHolds.queue[0].resolve({ address: '重来前的旧地址', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pageText(app.results).includes('重来前的旧地址'), false)
  assert.equal(navHrefs(app.results).length, 0)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 2, '重来后没有新请求')
  whereHolds.queue[1].resolve({ address: '重来后的巷段', location: whereHolds.queue[1].point })
  await waitFor(() => pageText(app.results).includes('重来后的巷段'), '新地址没出现')
  const point = navPoint(navHrefs(app.results)[0])
  assert.ok(distance(point, lanes.midB) < 20 || distance(point, lanes.midA) > 100)
  assert.ok(distance(point, lanes.midB) < 20)
})

alone('排除这段只排除当时的位置；改口后的同 id 巷段还在', async () => {
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '请求没发出')
  findButton(app.results, '排除这段').click()
  await waitFor(() => !findButton(app.results, '这段在哪'), '排除没有生效')
  await app.say(CORRECT)
  const again = findButton(app.results, '这段在哪')
  assert.ok(again, '七百米的新巷段不该被五百米的排除一起拿掉')
  whereHolds.queue[0].resolve({ address: '已排除的旧巷', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pageText(app.results).includes('已排除的旧巷'), false)
  assert.equal(navHrefs(app.results).length, 0)
})

alone('撤回改口后，仍对得上的地址可以留下来', async () => {
  const lanes = await probeLanes()
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '请求没发出')
  whereHolds.queue[0].resolve({ address: '五百米这段', location: whereHolds.queue[0].point })
  await waitFor(() => pageText(app.results).includes('五百米这段'), '地址没出现')
  await app.say(CORRECT)
  assert.equal(pageText(app.results).includes('五百米这段'), false)
  app.doc.getElementById('undo').click()
  await waitFor(() => findButton(app.results, '这段在哪') && app.status.textContent !== '正在对地图…', '撤回没有回到五百米')
  await waitFor(() => pageText(app.results).includes('五百米这段'), '撤回后原地址应还在')
  const point = navPoint(navHrefs(app.results)[0])
  assert.ok(distance(point, lanes.midA) < 20)
})

alone('草稿改距离后，旧卡片不能显示在新巷段上', async () => {
  const lanes = await probeLanes()
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '请求没发出')
  whereHolds.queue[0].resolve({ address: '草稿前的地址', location: whereHolds.queue[0].point })
  await waitFor(() => pageText(app.results).includes('草稿前的地址'), '地址没出现')
  await app.draft(CORRECT)
  assert.equal(pageText(app.results).includes('草稿前的地址'), false)
  assert.equal(navHrefs(app.results).some(href => {
    const point = navPoint(href)
    return point && distance(point, lanes.midA) < 20 && distance(point, lanes.midB) > 100
  }), false)
})

alone('语音草稿改口和输入草稿一样，不把旧导航留在新巷段', async () => {
  const lanes = await probeLanes()
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds, speech: true })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '请求没发出')
  app.doc.getElementById('mic').click()
  const rec = app.win.SpeechRecognition.active
  assert.ok(rec, '话筒没有开始')
  rec.onresult({ results: [[{ transcript: CORRECT }]] })
  await waitFor(() => app.finds() > 1 && app.status.textContent !== '正在对地图…', '语音草稿没有重算')
  whereHolds.queue[0].resolve({ address: '语音前的旧地址', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 50))
  assert.equal(pageText(app.results).includes('语音前的旧地址'), false)
  const bad = navHrefs(app.results).some(href => {
    const point = navPoint(href)
    return point && distance(point, lanes.midA) < 20
  })
  assert.equal(bad, false)
})

alone('地址空结果和报错只留在当时的场景', async () => {
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 1, '空结果请求没发出')
  whereHolds.queue[0].resolve(null)
  await waitFor(() => pageText(app.results).includes('这段还没查到门牌号'), '空结果没有提示')
  assert.equal(navHrefs(app.results).length, 0)
  await app.say(CORRECT)
  assert.equal(pageText(app.results).includes('这段还没查到门牌号'), false)

  findButton(app.results, '这段在哪').click()
  await waitFor(() => whereHolds.queue.length === 2, '报错请求没发出')
  await app.doc.getElementById('undo').click()
  await waitFor(() => app.status.textContent !== '正在对地图…', '撤回没完成')
  whereHolds.queue[1].reject(new Error('地址服务暂时不可用'))
  await new Promise(r => setTimeout(r, 40))
  assert.equal(pageText(app.results).includes('地址服务暂时不可用'), false)
  assert.equal(navHrefs(app.results).length, 0)
})

alone('正常巷段地址和地标导航仍指向当前点', async () => {
  const map = createFakeAdapter({ fixtures, counter: fastCounter() })
  const scene = await narrow(readClues(COFFEE), map)
  const mid = laneMidpoint(scene.lanes[0])
  const app = await boot()
  await app.say(COFFEE)
  const where = findButton(app.results, '这段在哪')
  assert.ok(where, '没有店的巷段应能查地址')
  where.click()
  await waitFor(() => navHrefs(app.results).length === 1, '正常地址没有导航')
  const point = navPoint(navHrefs(app.results)[0])
  assert.ok(distance(point, mid) < 20)
  assert.match(pageText(app.results), /这段在 .+ 附近/)

  await app.doc.getElementById('reset').click()
  await waitFor(() => app.prompt.textContent === '从哪里出来的？', '重来没有回到起点')
  await app.say(LANDMARK)
  const pick = findButton(app.results, '是这家药店')
  assert.ok(pick, '地标应能点选')
  pick.click()
  await waitFor(() => navHrefs(app.results).some(href => href.includes('uri.amap.com/navigation')), '地标没有导航')
  const landmark = navHrefs(app.results).map(navPoint).find(Boolean)
  assert.ok(distance(landmark, PHARMACY) < 5)
  assert.equal(pageText(app.results).includes('用高德地图步行导航'), false)
})


alone('近点草稿在防抖及新查询等待期间隔离旧卡、旧按钮和迟到地址', async () => {
  const lanes = await probeLanes(CLOSE)
  assert.equal(lanes.idA, lanes.idB)
  assert.ok(distance(lanes.midA, lanes.midB) > 0 && distance(lanes.midA, lanes.midB) < 20)
  const whereHolds = holdQueue()
  let releaseFind
  let delayFind = false
  const app = await boot({
    whereHolds,
    async findPlace(inner, ...args) {
      if (delayFind) await new Promise(resolve => { releaseFind = resolve })
      return inner.findPlace(...args)
    }
  })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  whereHolds.queue[0].resolve({ address: '五百米已完成卡', location: lanes.midA })
  await waitFor(() => navHrefs(app.results).length === 1)
  let oldLink
  walk(app.results, el => { if (el.href) oldLink = el })
  const oldButton = findButton(app.results, '这段在哪')
  oldButton.click()
  delayFind = true
  app.input.value = CLOSE
  app.input.dispatch('input')
  assert.equal(findButton(app.results, '这段在哪'), null)
  assert.equal(navHrefs(app.results).length, 0)
  oldButton.click()
  let prevented = false
  oldLink.dispatch('click', { preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(whereHolds.queue.length, 2)
  await waitFor(() => releaseFind, '新场景没有进入查询')
  whereHolds.queue[1].resolve({ address: '等待期迟到地址', location: lanes.midA })
  await new Promise(r => setTimeout(r, 30))
  assert.equal(app.status.textContent, '正在对地图…')
  assert.equal(findButton(app.results, '这段在哪'), null)
  assert.equal(navHrefs(app.results).length, 0)
  delayFind = false
  releaseFind()
  await waitFor(() => findButton(app.results, '这段在哪'))
  assert.equal(navHrefs(app.results).length, 0)
  assert.doesNotMatch(pageText(app.results), /五百米已完成卡|等待期迟到地址/)
  findButton(app.results, '这段在哪').click()
  whereHolds.queue[2].resolve({ address: '510米新地址', location: lanes.midB })
  await waitFor(() => pageText(app.results).includes('510米新地址'))
  assert.ok(distance(navPoint(navHrefs(app.results)[0]), lanes.midB) < 1)
})

alone('近点已完成卡只在原语义复用，撤回待定草稿也拒绝旧代次回填', async () => {
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  whereHolds.queue[0].resolve({ address: '原语义完成地址', location: whereHolds.queue[0].point })
  await waitFor(() => navHrefs(app.results).length === 1)
  let oldLink
  walk(app.results, el => { if (el.href) oldLink = el })
  const oldButton = findButton(app.results, '这段在哪')
  app.input.value = CLOSE
  app.input.dispatch('input')
  let prevented = false
  oldLink.dispatch('click', { preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  oldButton.click()
  assert.equal(whereHolds.queue.length, 1)
  assert.equal(navHrefs(app.results).length, 0)
  // Submitting the pending draft commits the same semantic change.
  await app.say(CLOSE)
  assert.equal(navHrefs(app.results).length, 0)
  app.doc.getElementById('undo').click()
  await waitFor(() => pageText(app.results).includes('原语义完成地址'))
  findButton(app.results, '这段在哪').click()
  app.input.value = CLOSE
  app.input.dispatch('input')
  app.doc.getElementById('undo').click()
  const button = await waitFor(() => findButton(app.results, '这段在哪'))
  whereHolds.queue[1].reject(new Error('前代次报错'))
  await new Promise(r => setTimeout(r, 30))
  assert.equal(findButton(app.results, '这段在哪'), button, '旧错误触发了重绘')
  assert.doesNotMatch(pageText(app.results), /前代次报错|正在查/)
  button.click()
  whereHolds.queue[2].resolve(null)
  await waitFor(() => pageText(app.results).includes('这段还没查到门牌号'))
})

alone('同 POI id 近点改口隔离迟到空详情与错误，当前请求正常完成', async () => {
  const detailHolds = holdQueue()
  const shops = []
  const app = await boot({
    detailHolds,
    async searchNearby(inner, keyword, center) {
      if (keyword === '馄饨') {
        const location = center.slice()
        shops.push(location)
        return [{ id: 'same-shop', name: '相邻馄饨店', address: '候选地址', location, type: '餐饮服务;小吃' }]
      }
      return inner.searchNearby(keyword, center)
    }
  })
  await app.say('从上海市人民广场出来，往西走五百米，巷口记不清了，右拐，卖馄饨')
  const oldAt = shops.at(-1)
  findButton(app.results, '就是这家').click()
  await app.say(CLOSE)
  const newAt = shops.at(-1)
  assert.ok(distance(oldAt, newAt) > 0 && distance(oldAt, newAt) < 20)
  const newButton = findButton(app.results, '就是这家')
  detailHolds.queue[0].resolve(null)
  await new Promise(r => setTimeout(r, 30))
  assert.equal(findButton(app.results, '就是这家'), newButton)
  assert.doesNotMatch(pageText(app.results), /没有查到详情|正在查/)
  newButton.click()
  findButton(app.results, '就是这家').click()
  detailHolds.queue[1].reject(new Error('同场景前一请求报错'))
  await new Promise(r => setTimeout(r, 30))
  assert.doesNotMatch(pageText(app.results), /同场景前一请求报错/)
  detailHolds.queue[2].resolve({ name: '相邻馄饨店', address: '当前新详情', location: newAt })
  await waitFor(() => pageText(app.results).includes('当前新详情'))
  assert.ok(distance(navPoint(navHrefs(app.results)[0]), newAt) < 1)
})

alone('话筒重来、手动改口和重新启用后，旧 result/error/end 均不能写回', async () => {
  const app = await boot({ speech: true, deferSpeechEnd: true })
  const mic = app.doc.getElementById('mic')
  const oldResult = rec => {
    rec.onresult({ results: [[{ transcript: WEST }]] })
    rec.onerror()
    rec.onend()
  }
  mic.click()
  const first = app.win.SpeechRecognition.active
  app.doc.getElementById('reset').click()
  await waitFor(() => app.status.textContent !== '正在对地图…')
  const before = app.finds()
  oldResult(first)
  assert.equal(app.input.value, '')
  assert.equal(mic.textContent, '话筒')
  mic.click()
  const second = app.win.SpeechRecognition.active
  app.doc.getElementById('correct').click()
  app.input.value = CLOSE
  app.input.dispatch('input')
  oldResult(second)
  assert.equal(app.input.value, CLOSE)
  assert.equal(app.status.textContent, '正在对地图…')
  mic.click()
  const third = app.win.SpeechRecognition.active
  mic.click()
  mic.click()
  const fourth = app.win.SpeechRecognition.active
  assert.notEqual(third, fourth)
  oldResult(third)
  assert.equal(mic.textContent, '停止')
  assert.equal(app.input.value, CLOSE)
  fourth.onresult({ results: [[{ transcript: WEST }]] })
  fourth.onend()
  assert.equal(app.input.value, WEST)
  await waitFor(() => app.finds() > before && findButton(app.results, '这段在哪'))
  assert.equal(mic.textContent, '话筒')
})

alone('回放入口近点仍可重新查询，不产生真实导航', async () => {
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds, live: false })
  await app.say(WEST)
  findButton(app.results, '这段在哪').click()
  await app.say(CLOSE)
  whereHolds.queue[0].resolve({ address: '旧回放地址', location: whereHolds.queue[0].point })
  await new Promise(r => setTimeout(r, 30))
  assert.doesNotMatch(pageText(app.results), /旧回放地址/)
  findButton(app.results, '这段在哪').click()
  whereHolds.queue[1].resolve({ address: '新回放地址', location: whereHolds.queue[1].point })
  await waitFor(() => pageText(app.results).includes('新回放地址'))
  assert.equal(navHrefs(app.results).length, 0)
})

alone('同语义草稿提交保留本代次请求，正常同地点可再次查询', async () => {
  const whereHolds = holdQueue()
  const app = await boot({ whereHolds })
  await app.draft(WEST)
  findButton(app.results, '这段在哪').click()
  const finds = app.finds()
  app.form.dispatch('submit')
  assert.equal(app.finds(), finds)
  whereHolds.queue[0].resolve({ address: '同语义提交地址', location: whereHolds.queue[0].point })
  await waitFor(() => pageText(app.results).includes('同语义提交地址'))
  findButton(app.results, '这段在哪').click()
  whereHolds.queue[1].resolve({ address: '同地点再次查询', location: whereHolds.queue[1].point })
  await waitFor(() => pageText(app.results).includes('同地点再次查询'))
  assert.equal(navHrefs(app.results).length, 1)
})

alone('正常回放 boot 从 fixtures 创建 adapter，近点改口后可查当前巷段', async () => {
  const { doc, win } = makeDoc()
  await startApp(doc, { win, fixtures, counter: fastCounter() })
  const input = doc.getElementById('say')
  const form = doc.getElementById('say-form')
  const results = doc.getElementById('results')
  input.value = WEST
  form.dispatch('submit')
  await waitFor(() => findButton(results, '这段在哪')).then(button => button.click())
  await waitFor(() => pageText(results).includes('这段在'))
  input.value = CLOSE
  form.dispatch('submit')
  assert.equal(findButton(results, '这段在哪'), null)
  await waitFor(() => findButton(results, '这段在哪')).then(button => button.click())
  await waitFor(() => pageText(results).includes('这段在'))
  assert.equal(navHrefs(results).length, 0)
})
