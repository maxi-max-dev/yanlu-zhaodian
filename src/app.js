import { createCallCounter, createAmapAdapter } from './amap-adapter.js'
import { createFakeAdapter } from './amap-fake.js'
import { readClues } from './engine.js'
import { narrow, applyExclusions, sceneGraphics, LANE_TEXT } from './narrow.js'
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
  } else if (visible.message && (visible.empty || visible.error)) {
    promptEl.textContent = visible.message
  } else if (visible.ask) {
    promptEl.textContent = visible.ask.text
  } else if ((visible.lanes || []).some(l => l.pois && l.pois.length)) {
    promptEl.textContent = '可能是这家'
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
        const btn = document.createElement('button')
        btn.type = 'button'
        btn.textContent = '排除'
        btn.addEventListener('click', () => exclude(p.id))
        row.append(name, tag, addr, btn)
        box.append(row)
      }
    } else {
      const p = document.createElement('p')
      p.textContent = LANE_TEXT
      box.append(p)
    }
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
  const sig = clueSignature(clues, chosen)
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
    plugins: ['AMap.PlaceSearch', 'AMap.Walking']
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
