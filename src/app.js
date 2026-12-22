import { createCallCounter, createAmapAdapter } from './amap-adapter.js'
import { createFakeAdapter } from './amap-fake.js'
import { readClues } from './engine.js'
import { narrow, applyExclusions, sceneGraphics, laneMidpoint, walkNavUrl, LANE_TEXT, WIDE_PROMPT, APPROX_NOTE } from './narrow.js'
import { derive, clueSignature, planUpdate } from './session.js'
import { resolveMode, REPLAY_LABEL } from './mode.js'
import { EXAMPLE as LIVE_EXAMPLE, REPLAY_EXAMPLE } from '../examples.js'
import { mountReplay } from './view.js'

const $ = (id) => document.getElementById(id)
const promptEl = $('prompt')
const logEl = $('log')
const resultsEl = $('results')
const chipsEl = $('chips')
const form = $('say-form')
const input = $('say')
const statusEl = $('status')
const captionEl = $('caption')
const callEl = $('call-count')
const flagEl = $('mode-flag')
const micBtn = $('mic')
const micNote = $('mic-note')
const demoBtn = $('demo')
const replayCanvas = $('replay')
const amapEl = $('amap')

const counter = createCallCounter()
counter.onChange(({ session }) => {
  callEl.textContent = '本次已调用高德 ' + session + ' 次'
})

let actions = []
let draft = ''
let scene = null
let lastSig = ''
let token = 0
let timer = 0
let demoToken = 0
let adapter = null
let map = null
let live = false
// 「就是这家」确认卡：点了 POI 的 id → 卡片内容；点了巷段 id → 那段的地址
const cards = new Map()
const replay = mountReplay(replayCanvas, (hit) => {
  statusEl.textContent = (hit.title || '这段') + ' · 可以排除'
  exclude(hit.kind === 'lane' ? hit.id : hit.id)
})

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function currentDerived() {
  return derive(actions, draft)
}

/** 当前该显示的场景（已按排除清单过滤）。 */
function currentVisible() {
  const d = currentDerived()
  return scene ? applyExclusions(scene, d.excluded) : null
}

function render(visible, derived) {
  const d = derived || currentDerived()
  logEl.textContent = ''
  for (const a of actions) {
    if (a.t !== 'say') continue
    const li = document.createElement('li')
    li.textContent = a.text
    logEl.append(li)
  }

  if (!visible) {
    promptEl.textContent = '从哪里出来的？'
  } else if (visible.message) {
    promptEl.textContent = visible.message
  } else if (visible.ask) {
    promptEl.textContent = visible.ask.text
  } else if ((visible.lanes || []).some(l => l.pois && l.pois.length)) {
    promptEl.textContent = visible.lanes.every(l => l.wide || !l.pois.length) ? WIDE_PROMPT : '可能是这家'
  } else if ((visible.lanes || []).length) {
    promptEl.textContent = LANE_TEXT
  } else if (visible.origin) {
    promptEl.textContent = '还想起别的吗？'
  } else {
    promptEl.textContent = '从哪里出来的？'
  }

  chipsEl.textContent = ''
  const chips = visible && visible.ask && !visible.empty ? visible.ask.chips || [] : []
  for (const chip of chips) {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'chip'
    b.textContent = chip.label
    b.addEventListener('click', () => {
      // 点选起点是在回答示例的提问，不打断示例
      if (chip.choose) return choose(chip.choose)
      stopDemo()
      if (chip.choose) choose(chip.choose)
      else commit(chip.say || chip.label, chip.skip || null)
    })
    chipsEl.append(b)
  }

  resultsEl.textContent = ''
  if (visible && !(visible.lanes || []).length) {
    for (const m of visible.mouths || []) {
      const p = document.createElement('p')
      p.className = 'mouth'
      p.textContent = '巷口候选 · ' + (m.name || '未命名')
      resultsEl.append(p)
    }
  }
  for (const lane of (visible && visible.lanes) || []) {
    const box = document.createElement('article')
    box.className = 'candidate'
    if (lane.pois && lane.pois.length) {
      for (const p of lane.pois) {
        const row = document.createElement('div')
        row.className = 'poi'
        const name = document.createElement('strong')
        name.textContent = p.name
        const tag = document.createElement('span')
        tag.className = 'tag'
        tag.textContent = p.label
        const addr = document.createElement('span')
        addr.className = 'addr'
        addr.textContent = p.address || ''
        const yes = document.createElement('button')
        yes.type = 'button'
        yes.textContent = '就是这家'
        yes.addEventListener('click', () => confirmPoi(p))
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = '排除'
        btn.addEventListener('click', () => exclude(p.id))
        row.append(name, tag, addr, yes, btn)
        box.append(row)
        const card = cards.get('poi:' + p.id)
        if (card) box.append(cardEl(card))
      }
    } else {
      const p = document.createElement('p')
      p.textContent = LANE_TEXT
      box.append(p)
      const where = document.createElement('button')
      where.type = 'button'
      where.textContent = '这段在哪'
      where.addEventListener('click', () => locateLane(lane))
      box.append(where)
      const card = cards.get('lane:' + lane.id)
      if (card) box.append(cardEl(card))
    }
    // 巷段名 + 近似标记
    const head = document.createElement('p')
    head.className = 'lane-head'
    head.textContent = '巷段 · ' + (lane.name || '未命名')
    if (lane.approx) {
      const note = document.createElement('span')
      note.className = 'approx'
      note.textContent = APPROX_NOTE
      head.append(note)
    }
    if (lane.note) {
      const why = document.createElement('span')
      why.className = 'approx'
      why.textContent = lane.note
      head.append(why)
    }
    box.prepend(head)

    const ex = document.createElement('button')
    ex.type = 'button'
    ex.textContent = '排除这段'
    ex.addEventListener('click', () => exclude(lane.id))
    box.append(ex)
    resultsEl.append(box)
  }

  if (statusEl.textContent === '正在对地图…') statusEl.textContent = ''
  draw(visible)
}

/** 确认卡：店详情（就是这家）或巷段地址（这段在哪）。 */
function cardEl(card) {
  const box = document.createElement('div')
  box.className = 'card'
  if (card.loading) {
    const p = document.createElement('p')
    p.className = 'card-line'
    p.textContent = '正在查…'
    box.append(p)
    return box
  }
  if (card.error) {
    const p = document.createElement('p')
    p.className = 'card-line'
    p.textContent = card.error
    box.append(p)
    return box
  }
  if (card.title) {
    const h = document.createElement('strong')
    h.textContent = card.title
    box.append(h)
  }
  for (const line of card.lines || []) {
    const p = document.createElement('p')
    p.className = 'card-line'
    p.textContent = line
    box.append(p)
  }
  if (card.nav) {
    const a = document.createElement('a')
    a.className = 'card-nav'
    a.href = card.nav
    a.target = '_blank'
    a.rel = 'noopener'
    a.textContent = '用高德地图步行导航'
    box.append(a)
  }
  return box
}

/** 「就是这家」：查 POI 详情，出一张确认卡。 */
async function confirmPoi(poi) {
  const key = 'poi:' + poi.id
  cards.set(key, { loading: true })
  render(currentVisible(), currentDerived())
  let detail = null
  try {
    detail = await adapter.poiDetail(poi.id)
  } catch (e) {
    cards.set(key, { error: (e && e.message) || '详情没查到。' })
    render(currentVisible(), currentDerived())
    return
  }
  if (!detail) {
    cards.set(key, { error: '这条店没有查到详情，先按地址过去看看。' })
    render(currentVisible(), currentDerived())
    return
  }
  const lines = []
  if (detail.address) lines.push(detail.address)
  if (detail.tel) lines.push('电话 ' + detail.tel)
  if (detail.rating != null) lines.push('评分 ' + detail.rating)
  if (detail.openTime) lines.push('营业 ' + detail.openTime)
  const loc = detail.location || poi.location
  cards.set(key, {
    title: detail.name || poi.name,
    lines,
    nav: walkNavUrl(loc, detail.name || poi.name)
  })
  render(currentVisible(), currentDerived())
}

/** 「这段在哪」：逆地理编码，报这段巷子的地址。 */
async function locateLane(lane) {
  const key = 'lane:' + lane.id
  const mid = laneMidpoint(lane)
  if (!mid) return
  cards.set(key, { loading: true })
  render(currentVisible(), currentDerived())
  let where = null
  try {
    where = await adapter.whereIs(mid)
  } catch (e) {
    cards.set(key, { error: (e && e.message) || '地址没查到。' })
    render(currentVisible(), currentDerived())
    return
  }
  if (!where || !where.address) {
    cards.set(key, { error: '这段还没查到门牌号。' })
    render(currentVisible(), currentDerived())
    return
  }
  cards.set(key, {
    title: '这段在哪',
    lines: ['这段在 ' + where.address + ' 附近'],
    nav: walkNavUrl(mid, (lane.name || '巷段') + ' ' + where.address)
  })
  render(currentVisible(), currentDerived())
}

function draw(visible) {
  const g = sceneGraphics(visible || {})
  if (!live) {
    replay.setGraphics(g)
    return
  }
  if (!adapter) return
  adapter.drawing.clear()
  if (g.band) adapter.drawing.band(g.band.center, g.band.dir, g.band.half, g.band.inner, g.band.outer)
  else if (g.sector) adapter.drawing.sector(g.sector.center, g.sector.dir, g.sector.half, g.sector.radius)
  for (const line of g.polylines) adapter.drawing.polyline(line.path)
  for (const m of g.markers) {
    adapter.drawing.marker(m.location, {
      title: m.title || '',
      content: '<div class="pin pin-' + (m.kind || 'poi') + '"></div>'
    })
  }
  const center = (visible && visible.origin && visible.origin.location) || (g.markers[0] && g.markers[0].location)
  if (!center || !map) return
  // 有巷段时把巷段和候选店框进视野，并避开下方面板
  const pts = []
  for (const line of g.polylines) for (const p of line.path || []) pts.push(p)
  if (pts.length && window.AMap && window.AMap.Bounds) {
    for (const m of g.markers) if (m.kind !== 'origin') pts.push(m.location)
    const lngs = pts.map(p => p[0]), lats = pts.map(p => p[1])
    const sw = [Math.min(...lngs), Math.min(...lats)], ne = [Math.max(...lngs), Math.max(...lats)]
    const panel = document.querySelector('.ticket')
    const bottom = panel ? Math.min(panel.getBoundingClientRect().height + 24, window.innerHeight * 0.6) : 40
    // avoid 顺序是 [上, 下, 左, 右]（12-18 实测）
    const A = window.AMap
    map.setBounds(new A.Bounds(new A.LngLat(sw[0], sw[1]), new A.LngLat(ne[0], ne[1])), true, [60, bottom, 60, 60])
    if (map.getZoom() > 18) map.setZoom(18)
    return
  }
  map.setCenter(center)
  map.setZoom(g.band ? 16 : g.sector ? 15 : 13)
}

function schedule(immediate) {
  const d = currentDerived()
  const clues = readClues(d.text)
  const chosen = d.chosen && d.chosen.originName === clues.origin ? d.chosen : null
  const sig = clueSignature(clues, chosen, d.skips)
  const visible = scene ? applyExclusions(scene, d.excluded) : null
  if (planUpdate(lastSig, sig, !!scene) === 'paint') {
    render(visible, d)
    return Promise.resolve()
  }
  clearTimeout(timer)
  return new Promise((resolve) => {
    const run = () => { runNarrow(sig, chosen, d).then(resolve, resolve) }
    if (immediate) run()
    else timer = setTimeout(run, 600)
  })
}

async function runNarrow(sig, chosen, d) {
  const my = ++token
  statusEl.textContent = '正在对地图…'
  const clues = readClues(d.text)
  const next = await narrow(clues, adapter, { skips: d.skips, chosen })
  if (my !== token) return
  scene = next
  lastSig = sig
  const now = currentDerived()
  render(applyExclusions(scene, now.excluded), now)
}

function commit(text, skip) {
  text = String(text || '').trim()
  if (!text) return schedule(true)
  actions.push({ t: 'say', text, skip: skip || null })
  cards.clear() // 新的一句会改变候选，旧确认卡收起
  draft = ''
  input.value = ''
  input.placeholder = '从哪出来，往哪走，多远，巷口有什么，往哪拐，卖什么'
  return schedule(true)
}

function choose(place) {
  const clues = readClues(currentDerived().text)
  actions.push({
    t: 'choose',
    place: {
      id: place.id,
      name: place.name,
      address: place.address || '',
      location: place.location,
      originName: clues.origin
    }
  })
  return schedule(true)
}

function exclude(id) {
  if (!id) return
  actions.push({ t: 'exclude', id })
  return schedule(true)
}

function stopDemo() {
  if (!demoToken) return
  demoToken += 1
  captionEl.textContent = ''
  demoBtn.textContent = '播放口述示例'
}

async function playDemo() {
  if (demoToken) { stopDemo(); return }
  const my = ++demoToken
  demoBtn.textContent = '停止示例'
  actions = []
  draft = ''
  input.value = ''
  scene = null
  lastSig = ''
  captionEl.textContent = ''
  cards.clear()
  for (const line of (live ? LIVE_EXAMPLE : REPLAY_EXAMPLE).lines) {
    if (my !== demoToken) return
    captionEl.textContent = line
    actions.push({ t: 'say', text: line })
    await schedule(true)
    await sleep(700)
  }
  if (my === demoToken) {
    captionEl.textContent = ''
    demoBtn.textContent = '播放口述示例'
    demoToken = 0
  }
}

function resetAll() {
  stopDemo()
  actions = []
  draft = ''
  input.value = ''
  scene = null
  lastSig = ''
  captionEl.textContent = ''
  statusEl.textContent = ''
  cards.clear()
  return schedule(true)
}

form.addEventListener('submit', (ev) => {
  ev.preventDefault()
  stopDemo()
  commit(input.value)
})
input.addEventListener('input', () => {
  stopDemo()
  draft = input.value
  schedule(false)
})
$('undo').addEventListener('click', () => {
  stopDemo()
  if (draft) {
    draft = ''
    input.value = ''
    schedule(true)
    return
  }
  actions.pop()
  cards.clear()
  schedule(true)
})
$('correct').addEventListener('click', () => {
  stopDemo()
  input.focus()
  input.placeholder = '说一句更正，后说的算数'
  statusEl.textContent = '直接说更正，后说的覆盖先说的。'
})
$('reset').addEventListener('click', () => { resetAll() })
demoBtn.addEventListener('click', () => { playDemo() })

const SR = window.SpeechRecognition || window.webkitSpeechRecognition
micNote.textContent = '浏览器语音识别可能由浏览器厂商在线处理。'
if (!SR) {
  micBtn.hidden = true
  micNote.textContent = '这个浏览器没有语音识别，可以用系统听写。浏览器语音识别可能由浏览器厂商在线处理。'
} else {
  let rec = null
  micBtn.addEventListener('click', () => {
    stopDemo()
    if (rec) { rec.stop(); return }
    rec = new SR()
    rec.lang = 'zh-CN'
    rec.interimResults = true
    rec.onresult = (ev) => {
      let text = ''
      for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript
      input.value = text
      draft = text
      schedule(false)
    }
    rec.onerror = () => { statusEl.textContent = '语音识别没有开始，可以改用系统听写。' }
    rec.onend = () => { rec = null; micBtn.textContent = '话筒' }
    micBtn.textContent = '停止'
    rec.start()
  })
}

window.addEventListener('resize', () => replay.resize())

async function loadAmap(resolved) {
  window._AMapSecurityConfig = { securityJsCode: resolved.securityJsCode }
  await new Promise((resolve, reject) => {
    const s = document.createElement('script')
    s.src = 'https://webapi.amap.com/loader.js'
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('高德脚本没有加载。'))
    document.head.appendChild(s)
  })
  if (!window.AMapLoader) throw new Error('高德脚本没有加载。')
  return window.AMapLoader.load({
    key: resolved.key,
    version: '2.0',
    plugins: ['AMap.PlaceSearch', 'AMap.Walking', 'AMap.Geocoder']
  })
}

async function boot() {
  const fixtureUrl = new URL('../fixtures/replay.json', import.meta.url)
  const res = await fetch(fixtureUrl)
  if (!res.ok) throw new Error('回放数据没有读到')
  const fixtures = await res.json()
  const resolved = resolveMode(window.AMAP_CONFIG || {})
  live = resolved.mode === 'live'
  if (!live) {
    flagEl.hidden = false
    flagEl.textContent = REPLAY_LABEL
    amapEl.hidden = true
    replayCanvas.hidden = false
    adapter = createFakeAdapter({ fixtures, counter })
  } else {
    flagEl.hidden = true
    replayCanvas.hidden = true
    amapEl.hidden = false
    const AMap = await loadAmap(resolved)
    map = new AMap.Map(amapEl, { zoom: 12, center: [121.47, 31.23] })
    adapter = createAmapAdapter({ AMap, map, counter })
  }
  replay.resize()
  await schedule(true)
}

boot().catch((e) => {
  statusEl.textContent = e && e.message ? e.message : '页面没有准备好。'
})
