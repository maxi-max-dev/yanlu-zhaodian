import { createCallCounter, createAmapAdapter } from './amap-adapter.js'
import { createFakeAdapter } from './amap-fake.js'
import { readClues } from './engine.js'
import { narrow, applyExclusions, sceneGraphics, laneMidpoint, walkNavUrl, LANE_TEXT, WIDE_PROMPT, WIDE_LABEL, APPROX_NOTE } from './narrow.js'
import { derive, clueSignature, planUpdate } from './session.js'
import { distance } from './geo.js'
import { resolveMode, REPLAY_LABEL } from './mode.js'
import { EXAMPLE as LIVE_EXAMPLE, REPLAY_EXAMPLE, ANCHOR_EXAMPLE } from '../examples.js'
import { mountReplay } from './view.js'
import {
  wantsAnchor, listAnchors, pickLabel,
  freshAnchor, nextAnchorState, inferOffset, formatGcj, anchorGraphics,
  landmarkNav, bearingFromClick, sideLabel, OFFSET_PRESETS, DEFAULT_OFFSET_M, MAX_OFFSET_M
} from './anchor.js'

let doc = null
let win = null
const $ = (id) => doc.getElementById(id)
let promptEl = null
let logEl = null
let resultsEl = null
let chipsEl = null
let form = null
let input = null
let statusEl = null
let captionEl = null
let callEl = null
let flagEl = null
let micBtn = null
let micNote = null
let demoBtn = null
let replayCanvas = null
let amapEl = null

function bindDom() {
  promptEl = $('prompt')
  logEl = $('log')
  resultsEl = $('results')
  chipsEl = $('chips')
  form = $('say-form')
  input = $('say')
  statusEl = $('status')
  captionEl = $('caption')
  callEl = $('call-count')
  flagEl = $('mode-flag')
  micBtn = $('mic')
  micNote = $('mic-note')
  demoBtn = $('demo')
  replayCanvas = $('replay')
  amapEl = $('amap')
  replay = mountReplay(replayCanvas, (hit) => {
    statusEl.textContent = (hit.title || '这段') + ' · 可以排除'
    exclude(hit.kind === 'lane' ? hit.id : hit.id)
  }, (lnglat) => {
    applyMapBearing(lnglat)
  })
}

let counter = null
let actions = []
let draft = ''
let scene = null
let lastSig = ''
let token = 0
let sceneGeneration = 0
let desiredSig = null
let scenePending = true
let renderSerial = 0
let recognition = null
let recognitionStopping = false
let timer = 0
let demoToken = 0, demoSerial = 0
let adapter = null
let map = null
let live = false
// 「就是这家」确认卡：点了 POI 的 id → 卡片内容；点了巷段 id → 那段的地址。
// 已完成的卡按线索签名和候选 id 缓存，撤回时可以复用。请求还绑定场景代次。
const cards = new Map()
const inflight = new Map()
let reqSerial = 0
const PLACE_MATCH_M = 20
let anchorUi = freshAnchor()
let replay = null

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms))
}

function currentDerived() {
  return derive(actions, draft)
}

function cluesOf(d) {
  const derived = d || currentDerived()
  const clues = readClues(derived.text)
  if (anchorUi.manual) clues.unlisted = true
  return clues
}

function dropAnchor(action) {
  anchorUi = nextAnchorState(anchorUi, action)
}

/** 线索变了或换了地标：面板可以还在，推测点不能留。 */
function clearInference() {
  const manual = anchorUi.manual
  const open = anchorUi.open
  anchorUi = freshAnchor()
  anchorUi.manual = manual
  anchorUi.open = open
}

/** 当前该显示的场景（已按排除清单过滤）。 */
function near(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length < 2 || b.length < 2) return false
  if (![a[0], a[1], b[0], b[1]].every(n => typeof n === 'number' && Number.isFinite(n))) return false
  return distance(a, b) <= PLACE_MATCH_M
}

function spotOf(visible, id) {
  if (!visible || !id) return null
  for (const lane of visible.lanes || []) {
    if (lane.id === id) return laneMidpoint(lane)
    for (const p of lane.pois || []) if (p.id === id && p.location) return p.location
  }
  for (const m of visible.mouths || []) if (m.id === id && m.location) return m.location
  for (const a of visible.anchorOptions || []) if (a.id === id && a.location) return a.location
  if (visible.origin && visible.origin.id === id) return visible.origin.location || null
  return null
}

/** 排除记的是当时的位置。同 id 的新虚拟巷或另一家店不跟着消失。 */
function excludedIds() {
  const ids = []
  for (const a of actions) {
    if (a.t !== 'exclude' || !a.id) continue
    if (a.at) {
      const now = spotOf(scene, a.id)
      if (!now || !near(now, a.at)) continue
    }
    ids.push(a.id)
  }
  return ids
}

function currentVisible() {
  return !scenePending && scene ? applyExclusions(scene, excludedIds()) : null
}

function cardKey(key) {
  return JSON.stringify([lastSig, key])
}

function cardFor(key, at) {
  const card = cards.get(cardKey(key))
  if (!card || !at || card.at[0] !== at[0] || card.at[1] !== at[1]) return null
  return card
}

function beginLookup(key, at) {
  if (scenePending) return null
  const request = { key: cardKey(key), generation: sceneGeneration, id: ++reqSerial }
  inflight.set(request.key, request)
  publishCard(request, { loading: true, at })
  return request
}

function publishCard(request, card) {
  if (scenePending || request.generation !== sceneGeneration || inflight.get(request.key)?.id !== request.id) return
  cards.set(request.key, card)
  if (!card.loading) inflight.delete(request.key)
  render(currentVisible(), currentDerived())
}

function invalidateRequests() {
  ++sceneGeneration
  for (const key of inflight.keys()) {
    if (cards.get(key)?.loading) cards.delete(key)
  }
  inflight.clear()
}

function invalidateLookups() {
  invalidateRequests()
  cards.clear()
  desiredSig = null
  scenePending = true
}

// Detached controls cannot act on a newer render or a pending scene.
function sceneEvent(el, type, handler) {
  const rendered = renderSerial
  el.addEventListener(type, (ev) => {
    if (scenePending || rendered !== renderSerial) {
      ev.preventDefault()
      return
    }
    handler(ev)
  })
}

function render(visible, derived) {
  ++renderSerial
  const d = derived || currentDerived()
  const clues = cluesOf(d)
  const ambiguous = visible?.anchorOptions?.length && !visible.ask && !visible.lanes?.length
  if (wantsAnchor(clues) || ambiguous) anchorUi.open = true
  else if (!anchorUi.manual) anchorUi.open = false
  logEl.textContent = ''
  for (const a of actions) {
    if (a.t !== 'say') continue
    const li = doc.createElement('li')
    li.textContent = a.text
    logEl.append(li)
  }

  const resolved = visible?.origin && !visible.needChoice && !visible.stopped
  const anchorReady = anchorUi.open && resolved
  if (anchorReady) visible = { ...visible, ask: null, lanes: [], mouths: [] }
  if (!visible) {
    promptEl.textContent = '从哪里出来的？'
  } else if (anchorReady) {
    const {item, choices} = anchorChoices(visible)
    promptEl.textContent = !item ? (choices[0]?.role === 'origin' ? '还没认出地标，先回到起点？' : '你记得的是哪一处？')
      : anchorUi.forgotten ? '先到这里，再看周围' : anchorUi.pickOnMap ? '在图上点一下店的方向' : '店在这个地点的哪一边？'
  } else if (visible.message) {
    promptEl.textContent = visible.message
  } else if (visible.ask) {
    promptEl.textContent = visible.ask.text
  } else if ((visible.lanes || []).some(l => l.pois && l.pois.length)) {
    promptEl.textContent = visible.lanes.every(l => l.pois.every(p => p.label === WIDE_LABEL)) ? WIDE_PROMPT : '可能是这家'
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
    const b = doc.createElement('button')
    b.type = 'button'
    b.className = 'chip'
    b.textContent = chip.label
    sceneEvent(b, 'click', () => {
      // 点选起点是在回答示例的提问，不打断示例
      if (chip.choose) return choose(chip.choose)
      stopDemo()
      if (chip.choose) choose(chip.choose)
      else commit(chip.say || chip.label, chip.skip || null)
    })
    chipsEl.append(b)
  }

  resultsEl.textContent = ''
  if (resolved && (anchorReady || visible.lanes?.length || visible.anchorOptions?.length || !visible.ask)) {
    resultsEl.append(anchorPanel(visible, clues))
  }
  if (visible && !(visible.lanes || []).length) {
    for (const m of visible.mouths || []) {
      const p = doc.createElement('p')
      p.className = 'mouth'
      p.textContent = '巷口候选 · ' + (m.name || '未命名')
      resultsEl.append(p)
    }
  }
  for (const lane of (visible && visible.lanes) || []) {
    const box = doc.createElement('article')
    box.className = 'candidate'
    if (lane.pois && lane.pois.length) {
      for (const p of lane.pois) {
        const row = doc.createElement('div')
        row.className = 'poi'
        const name = doc.createElement('strong')
        name.textContent = p.name
        const tag = doc.createElement('span')
        tag.className = 'tag'
        tag.textContent = p.label
        const addr = doc.createElement('span')
        addr.className = 'addr'
        addr.textContent = p.address || ''
        const yes = doc.createElement('button')
        yes.type = 'button'
        yes.textContent = '就是这家'
        sceneEvent(yes, 'click', () => confirmPoi(p))
        const btn = doc.createElement('button')
        btn.type = 'button'
        btn.textContent = '排除'
        sceneEvent(btn, 'click', () => exclude(p.id))
        row.append(name, tag, addr, yes, btn)
        box.append(row)
        const card = cardFor('poi:' + p.id, p.location)
        if (card) box.append(cardEl(card))
      }
    } else {
      const p = doc.createElement('p')
      p.textContent = LANE_TEXT
      box.append(p)
      const where = doc.createElement('button')
      where.type = 'button'
      where.textContent = '这段在哪'
      sceneEvent(where, 'click', () => locateLane(lane))
      box.append(where)
      const card = cardFor('lane:' + lane.id, laneMidpoint(lane))
      if (card) box.append(cardEl(card))
    }
    // 巷段名 + 近似标记
    const head = doc.createElement('p')
    head.className = 'lane-head'
    head.textContent = lane.ring ? '起点周围' : '巷段 · ' + (lane.name || '未命名')
    if (lane.approx) {
      const note = doc.createElement('span')
      note.className = 'approx'
      note.textContent = APPROX_NOTE
      head.append(note)
    }
    if (lane.note) {
      const why = doc.createElement('span')
      why.className = 'approx'
      why.textContent = lane.note
      head.append(why)
    }
    box.prepend(head)

    const ex = doc.createElement('button')
    ex.type = 'button'
    ex.textContent = lane.ring ? '排除这一组' : '排除这段'
    sceneEvent(ex, 'click', () => exclude(lane.id))
    box.append(ex)
    resultsEl.append(box)
  }

  if (statusEl.textContent === '正在对地图…') statusEl.textContent = ''
  draw(visible, clues)
  if (doc.activeElement !== input) doc.querySelector('.ticket').scrollTop = 0
}

/** 确认卡：店详情（就是这家）或巷段地址（这段在哪）。 */
function cardEl(card) {
  const box = doc.createElement('div')
  box.className = 'card'
  if (card.loading) {
    const p = doc.createElement('p')
    p.className = 'card-line'
    p.textContent = '正在查…'
    box.append(p)
    return box
  }
  if (card.error) {
    const p = doc.createElement('p')
    p.className = 'card-line'
    p.textContent = card.error
    box.append(p)
    return box
  }
  if (card.title) {
    const h = doc.createElement('strong')
    h.textContent = card.title
    box.append(h)
  }
  for (const line of card.lines || []) {
    const p = doc.createElement('p')
    p.className = 'card-line'
    p.textContent = line
    box.append(p)
  }
  if (card.nav) {
    const a = doc.createElement('a')
    a.className = 'card-nav'
    a.href = card.nav
    a.target = '_blank'
    a.rel = 'noopener'
    a.textContent = '用高德地图步行导航'
    sceneEvent(a, 'click', () => {})
    box.append(a)
  }
  return box
}

/** 「就是这家」：查 POI 详情，出一张确认卡。 */
async function confirmPoi(poi) {
  const key = 'poi:' + poi.id
  const at = Array.isArray(poi.location) ? poi.location.slice() : null
  if (!at) return
  const request = beginLookup(key, at)
  if (!request) return
  let detail = null
  try {
    detail = await adapter.poiDetail(poi.id)
  } catch (e) {
    publishCard(request, { error: (e && e.message) || '详情没查到。', at })
    return
  }
  if (!detail) {
    publishCard(request, { error: '这条店没有查到详情，先按地址过去看看。', at })
    return
  }
  const detailOk = !detail.location || near(detail.location, at)
  const lines = []
  if (detailOk && detail.address) lines.push(detail.address)
  else if (poi.address) lines.push(poi.address)
  if (detailOk && detail.tel) lines.push('电话 ' + detail.tel)
  if (detailOk && detail.rating != null) lines.push('评分 ' + detail.rating)
  if (detailOk && detail.openTime) lines.push('营业 ' + detail.openTime)
  const navAt = detailOk && detail.location ? detail.location : at
  const title = detailOk ? (detail.name || poi.name) : poi.name
  publishCard(request, {
    title,
    lines,
    nav: live ? walkNavUrl(navAt, title) : '',
    at
  })
}

/** 「这段在哪」：逆地理编码，报这段巷子的地址。 */
async function locateLane(lane) {
  const key = 'lane:' + lane.id
  const mid = laneMidpoint(lane)
  if (!mid) return
  const at = mid.slice()
  const request = beginLookup(key, at)
  if (!request) return
  let where = null
  try {
    where = await adapter.whereIs(at)
  } catch (e) {
    publishCard(request, { error: (e && e.message) || '地址没查到。', at })
    return
  }
  if (!where || !where.address) {
    publishCard(request, { error: '这段还没查到门牌号。', at })
    return
  }
  const navAt = where.location && near(where.location, at) ? where.location : at
  publishCard(request, {
    title: '这段在哪',
    lines: ['这段在 ' + where.address + ' 附近'],
    nav: live ? walkNavUrl(navAt, (lane.name || '巷段') + ' ' + where.address) : '',
    at
  })
}

function anchorChoices(visible) {
  const choices = listAnchors(visible)
  if (anchorUi.selectedId && !choices.some(c => c.id === anchorUi.selectedId)) {
    anchorUi = { ...anchorUi, selectedId: null, side: null, forgotten: false, pickOnMap: false, metres: DEFAULT_OFFSET_M }
  }
  const item = choices.find(c => c.id === anchorUi.selectedId) || null
  let guess = null
  if (item && !anchorUi.forgotten && anchorUi.side != null) {
    guess = inferOffset(item.location, { side: anchorUi.side, metres: anchorUi.metres, arrival: item.arrival }).point
  }
  return { choices, item, guess }
}

function anchorPanel(visible, clues) {
  const wrap = doc.createElement('div')
  wrap.className = 'anchor-box'
  if (!anchorUi.open) {
    const open = doc.createElement('button')
    open.type = 'button'
    open.id = 'unlisted-path'
    open.textContent = '店没收录，找位置'
    sceneEvent(open, 'click', () => {
      anchorUi = { ...anchorUi, open: true, manual: true }
      render(currentVisible(), currentDerived())
    })
    wrap.append(open)
    return wrap
  }
  const { choices, item, guess } = anchorChoices(visible)
  if (anchorUi.manual) {
    const back = doc.createElement('button')
    back.textContent = '返回找店'
    back.type = 'button'
    sceneEvent(back, 'click', () => { dropAnchor('reset'); render(currentVisible()) })
    wrap.append(back)
  }
  if (!item) {
    for (const choice of choices) {
      const row = doc.createElement('div')
      row.className = 'anchor-choice'
      const name = doc.createElement('strong')
      name.textContent = choice.name
      const addr = doc.createElement('span')
      addr.className = 'addr'
      addr.textContent = choice.address || '地址未标'
      const yes = doc.createElement('button')
      yes.type = 'button'
      yes.textContent = pickLabel(choice)
      sceneEvent(yes, 'click', () => {
        anchorUi = nextAnchorState(anchorUi, 'select', choice.id)
        render(currentVisible(), currentDerived())
      })
      row.append(name, addr, yes)
      wrap.append(row)
    }
    if (!choices.length) {
      const p = doc.createElement('p')
      p.textContent = '还没有能确定的点。'
      wrap.append(p)
    }
    return wrap
  }
  const head = doc.createElement('p')
  head.className = 'chosen-place'
  head.textContent = '已确认 · ' + item.name + (item.address ? ' · ' + item.address : '')
  wrap.append(head)
  wrap.append(coordLine(item.location, '地标坐标'))
  const nav = landmarkNav(item.location, item.name, !live)
  if (nav.href) {
    const a = doc.createElement('a')
    a.className = 'card-nav'
    a.href = nav.href
    a.target = '_blank'
    a.rel = 'noopener'
    a.textContent = '步行导航到这个地标'
    sceneEvent(a, 'click', () => {})
    wrap.append(a)
  }
  const change = doc.createElement('button')
  change.type = 'button'
  change.textContent = '换一个地点'
  sceneEvent(change, 'click', () => {
    anchorUi = nextAnchorState(anchorUi, 'select', null)
    anchorUi.selectedId = null
    render(currentVisible(), currentDerived())
  })
  head.append(change)

  const sides = doc.createElement('div')
  sides.className = 'chips'
  for (const side of ['东', '南', '西', '北']) {
    const b = doc.createElement('button')
    b.type = 'button'
    b.className = 'chip'
    b.textContent = side
    if (anchorUi.side === side) b.setAttribute('aria-pressed', 'true')
    sceneEvent(b, 'click', () => {
      anchorUi = nextAnchorState(anchorUi, 'side', side)
      render(currentVisible(), currentDerived())
    })
    sides.append(b)
  }
  const mapBtn = doc.createElement('button')
  mapBtn.type = 'button'
  mapBtn.className = 'chip'
  mapBtn.textContent = anchorUi.pickOnMap ? '正在地图上点方向' : '在地图上点选方向'
  sceneEvent(mapBtn, 'click', () => {
    anchorUi = nextAnchorState(anchorUi, 'pick')
    statusEl.textContent = ''
    render(currentVisible(), currentDerived())
  })
  const forget = doc.createElement('button')
  forget.type = 'button'
  forget.className = 'chip'
  forget.textContent = /药/.test(item.name || '') ? '记不清，只到药店' : '记不清，只到这里'
  sceneEvent(forget, 'click', () => {
    anchorUi = nextAnchorState(anchorUi, 'forget')
    render(currentVisible(), currentDerived())
  })
  sides.append(mapBtn, forget)
  wrap.append(sides)
  if (anchorUi.side != null && !anchorUi.forgotten) {
    const where = doc.createElement('p')
    where.textContent = '向' + sideLabel(anchorUi.side) + '约 ' + anchorUi.metres + ' 米'
    wrap.append(where)
    const dists = doc.createElement('div')
    dists.className = 'chips'
    for (const metres of OFFSET_PRESETS) {
      const b = doc.createElement('button')
      b.type = 'button'
      b.className = 'chip'
      b.textContent = metres + ' 米'
      if (metres === anchorUi.metres) b.setAttribute('aria-pressed', 'true')
      sceneEvent(b, 'click', () => {
        anchorUi = nextAnchorState(anchorUi, 'metres', metres)
        render(currentVisible(), currentDerived())
      })
      dists.append(b)
    }
    const custom = doc.createElement('input')
    custom.className = 'metres-input'
    custom.inputMode = 'numeric'
    custom.placeholder = '自填米'
    custom.setAttribute('aria-label', '自填推测距离')
    sceneEvent(custom, 'change', () => {
      const next = nextAnchorState(anchorUi, 'metres', custom.value)
      if (next.metres === anchorUi.metres && String(custom.value) !== String(anchorUi.metres)) {
        statusEl.textContent = '距离用 1 到 ' + MAX_OFFSET_M + ' 米。'
        return
      }
      anchorUi = next
      render(currentVisible(), currentDerived())
    })
    dists.append(custom)
    wrap.append(dists)
  }
  if (guess) {
    wrap.append(coordLine(guess, '推测坐标'))
    const note = doc.createElement('p')
    note.className = 'guess-note'
    note.textContent = live ? '虚线圈是推测位置，导航只到已确认的地点。' : '虚线圈是推测位置。回放使用模拟坐标。'
    wrap.append(note)
  }
  return wrap
}

function coordLine(location, label) {
  const row = doc.createElement('p')
  row.className = 'coord'
  const text = formatGcj(location)
  row.textContent = label + ' GCJ-02 ' + text
  const copy = doc.createElement('button')
  copy.type = 'button'
  copy.textContent = '复制'
  sceneEvent(copy, 'click', async () => {
    try {
      await navigator.clipboard.writeText(text)
      copy.textContent = '已复制'
    } catch {
      const selection = win.getSelection()
      const range = doc.createRange()
      range.selectNodeContents(row.firstChild)
      range.setStart(row.firstChild, row.firstChild.length - text.length)
      selection.removeAllRanges()
      selection.addRange(range)
      copy.textContent = '请手动复制'
    }
  })
  row.append(copy)
  return row
}

function applyMapBearing(lnglat) {
  if (!anchorUi.pickOnMap) return
  const { item } = anchorChoices(currentVisible())
  if (!item) return
  const hit = bearingFromClick(item.location, lnglat)
  if (hit.reason === 'same-point') {
    statusEl.textContent = '点在地标上了，请点它的某一侧。'
    return
  }
  if (hit.bearing == null) return
  anchorUi = nextAnchorState(anchorUi, 'side', hit.bearing)
  render(currentVisible(), currentDerived())
}

function fitMap(points) {
  if (!map || !win.AMap || !win.AMap.Bounds || !points.length) return false
  const A = win.AMap
  const lngs = points.map(p => p[0]), lats = points.map(p => p[1])
  let sw = [Math.min(...lngs), Math.min(...lats)]
  let ne = [Math.max(...lngs), Math.max(...lats)]
  if (points.length === 1) {
    sw = [sw[0] - 0.0004, sw[1] - 0.0004]
    ne = [ne[0] + 0.0004, ne[1] + 0.0004]
  }
  sw = sw.map(x => x - 0.00004)
  ne = ne.map(x => x + 0.00004)
  const panel = doc.querySelector('.ticket')
  const bottom = panel ? Math.min(panel.getBoundingClientRect().height + 24, win.innerHeight * 0.6) : 40
  map.setBounds(new A.Bounds(new A.LngLat(sw[0], sw[1]), new A.LngLat(ne[0], ne[1])), true, [72, bottom, 72, 72])

  return true
}

function draw(visible) {
  const g = sceneGraphics(visible || {})
  const { item, guess } = anchorChoices(visible || {})
  const extra = anchorGraphics(anchorUi.open ? item : null, anchorUi.open ? guess : null, !live)
  if (anchorUi.open && visible?.origin && !visible.stopped) {
    const marks = extra.focus.length ? extra.markers : listAnchors(visible).map(a =>
      ({kind: 'anchor', title: a.name, id: a.id, location: a.location}))
    Object.assign(g, { markers: marks, focus: marks.map(m => m.location), band: null, sector: null, polylines: [] })
  }
  replay.setPickMode(!!(anchorUi.open && anchorUi.pickOnMap && item))
  if (!live) {
    replay.setGraphics(g)
    return
  }
  if (!adapter) return
  adapter.drawing.clear()
  if (g.band) adapter.drawing.band(g.band.center, g.band.dir, g.band.half, g.band.inner, g.band.outer)
  else if (g.sector) adapter.drawing.sector(g.sector.center, g.sector.dir, g.sector.half, g.sector.radius)
  for (const line of g.polylines) adapter.drawing.polyline(line.path)
  if (guess && item && anchorUi.open) adapter.drawing.polyline([item.location,guess], {strokeStyle:'dashed', strokeWeight:2,strokeColor:'#ae4525'})
  for (const m of g.markers) {
    adapter.drawing.marker(m.location, {
      title: m.title || '',
      content: '<div class="pin pin-' + (m.kind || 'poi') + '"></div>'
    })
  }
  if (g.focus && g.focus.length && fitMap(g.focus)) return
  if (visible?.lanes?.some(x => x.ring) && g.markers.length && fitMap(g.markers.map(x => x.location))) return
  const center = (visible && visible.origin && visible.origin.location) || (g.markers[0] && g.markers[0].location)
  if (!center || !map) return
  // 有巷段时把巷段和候选店框进视野，并避开下方面板
  const pts = []
  for (const line of g.polylines) for (const p of line.path || []) pts.push(p)
  if (pts.length && win.AMap && win.AMap.Bounds) {
    for (const m of g.markers) if (m.kind !== 'origin') pts.push(m.location)
    if (fitMap(pts)) return
  }
  map.setCenter(center)
  map.setZoom(g.band ? 16 : g.sector ? 15 : 13)
}

function schedule(immediate) {
  const d = currentDerived()
  const clues = readClues(d.text)
  const chosen = d.chosen && d.chosen.originName === clues.origin ? d.chosen : null
  clearTimeout(timer)
  ++token
  const sig = clueSignature(clues, chosen, d.skips)
  if (desiredSig !== sig) {
    invalidateRequests()
    desiredSig = sig
  }
  if (planUpdate(lastSig, sig, !!scene) === 'paint') {
    scenePending = false
    render(currentVisible(), d)
    return Promise.resolve()
  }
  scenePending = true
  clearInference()
  render(null, d)
  statusEl.textContent = '正在对地图…'
  return new Promise((resolve) => {
    const run = () => {
      const task = runNarrow(sig, chosen, d)
      const epoch = token
      task.catch(() => {
        if (epoch !== token) return
        scene = null
        render(null, d)
        statusEl.textContent = '这次查询没有完成，请稍后再试。'
      }).finally(resolve)
    }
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
  scenePending = false
  const now = currentDerived()
  render(applyExclusions(scene, excludedIds()), now)
}

function commit(text, skip) {
  cancelRecognition()
  text = String(text || '').trim()
  if (!text) return schedule(true)
  actions.push({ t: 'say', text, skip: skip || null })
  dropAnchor('say')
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
  if (scenePending || !id) return
  const at = spotOf(currentVisible(), id)
  actions.push({ t: 'exclude', id, at: at ? at.slice() : null })
  clearInference()
  return schedule(true)
}

function stopDemo() {
  if (!demoToken) return
  demoToken = 0
  captionEl.textContent = ''
  demoBtn.textContent = '播放口述示例'
}

async function playDemo() {
  cancelRecognition()
  if (demoToken) { stopDemo(); return }
  const my = demoToken = ++demoSerial
  demoBtn.textContent = '停止示例'
  actions = []
  draft = ''
  input.value = ''
  scene = null
  lastSig = ''
  captionEl.textContent = ''
  invalidateLookups()
  dropAnchor('reset')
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
  cancelRecognition()
  stopDemo()
  actions = []
  draft = ''
  input.value = ''
  scene = null
  lastSig = ''
  captionEl.textContent = ''
  statusEl.textContent = ''
  invalidateLookups()
  dropAnchor('reset')
  return schedule(true)
}

function playAnchorExample() {
  cancelRecognition()
  stopDemo()
  actions = []
  draft = ''
  input.value = ''
  scene = null
  lastSig = ''
  captionEl.textContent = ''
  invalidateLookups()
  dropAnchor('reset')
  const line = live ? ANCHOR_EXAMPLE.live : ANCHOR_EXAMPLE.replay
  return commit(line)
}

function cancelRecognition() {
  const rec = recognition
  if (!rec) return
  recognition = null
  recognitionStopping = false
  micBtn.textContent = '话筒'
  try {
    if (rec.abort) rec.abort()
    else rec.stop()
  } catch { /* Recognition may already have ended. */ }
}

function attachUi() {
  form.addEventListener('submit', (ev) => {
    ev.preventDefault()
    stopDemo()
    commit(input.value)
  })
  input.addEventListener('input', () => {
    cancelRecognition()
    stopDemo()
    draft = input.value
    schedule(false)
  })
  $('undo').addEventListener('click', () => {
    cancelRecognition()
    stopDemo()
    dropAnchor('undo')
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
    cancelRecognition()
    stopDemo()
    input.focus()
    input.placeholder = '说一句更正，后说的算数'
    statusEl.textContent = '直接说更正，后说的覆盖先说的。'
  })
  $('reset').addEventListener('click', () => { resetAll() })
  demoBtn.addEventListener('click', () => { playDemo() })
  $('anchor-demo').addEventListener('click', () => { playAnchorExample() })

  const SR = win.SpeechRecognition || win.webkitSpeechRecognition
  micNote.textContent = '浏览器语音识别可能由浏览器厂商在线处理。'
  if (!SR) {
    micBtn.hidden = true
    micNote.textContent = '这个浏览器没有语音识别，可以用系统听写。浏览器语音识别可能由浏览器厂商在线处理。'
  } else {
    micBtn.addEventListener('click', () => {
      stopDemo()
      if (recognition && !recognitionStopping) {
        recognitionStopping = true
        micBtn.textContent = '话筒'
        try { recognition.stop() } catch { cancelRecognition() }
        return
      }
      cancelRecognition()
      const rec = recognition = new SR()
      rec.lang = 'zh-CN'
      rec.interimResults = true
      rec.onresult = (ev) => {
        if (recognition !== rec) return
        let text = ''
        for (let i = 0; i < ev.results.length; i++) text += ev.results[i][0].transcript
        input.value = text
        draft = text
        schedule(false)
      }
      rec.onerror = () => {
        if (recognition !== rec) return
        cancelRecognition()
        statusEl.textContent = '语音识别没有开始，可以改用系统听写。'
      }
      rec.onend = () => {
        if (recognition !== rec) return
        recognition = null
        recognitionStopping = false
        micBtn.textContent = '话筒'
      }
      micBtn.textContent = '停止'
      try { rec.start() } catch { rec.onerror() }
    })
  }

  if (win.addEventListener) win.addEventListener('resize', () => replay.resize())
}

async function loadAmap(resolved) {
  win._AMapSecurityConfig = { securityJsCode: resolved.securityJsCode }
  await new Promise((resolve, reject) => {
    const s = doc.createElement('script')
    s.src = 'https://webapi.amap.com/loader.js'
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('高德脚本没有加载。'))
    doc.head.appendChild(s)
  })
  if (!win.AMapLoader) throw new Error('高德脚本没有加载。')
  return win.AMapLoader.load({
    key: resolved.key,
    version: '2.0',
    plugins: ['AMap.PlaceSearch', 'AMap.Walking', 'AMap.Geocoder']
  })
}

async function boot(options = {}) {
  counter = options.counter || createCallCounter()
  let fixtures = options.fixtures || null
  if (!options.adapter && !fixtures) {
    const fixtureUrl = new URL('../fixtures/replay.json', import.meta.url)
    const res = await fetch(fixtureUrl)
    if (!res.ok) throw new Error('回放数据没有读到')
    fixtures = await res.json()
  }
  const resolved = resolveMode(win.AMAP_CONFIG || {})
  live = options.live != null ? !!options.live : resolved.mode === 'live'
  counter.onChange(({ session }) => {
    callEl.textContent = (live ? '高德调用 ' : '回放 ') + session + ' 次'
  })
  if (options.adapter) {
    adapter = options.adapter
    if (live) {
      flagEl.hidden = true
      replayCanvas.hidden = true
      amapEl.hidden = false
    } else {
      flagEl.hidden = false
      flagEl.textContent = REPLAY_LABEL
      amapEl.hidden = true
      replayCanvas.hidden = false
    }
  } else if (!live) {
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
    map.on('click', (ev) => {
      const ll = ev && ev.lnglat
      if (!ll) return
      const lng = typeof ll.getLng === 'function' ? ll.getLng() : ll.lng
      const lat = typeof ll.getLat === 'function' ? ll.getLat() : ll.lat
      applyMapBearing([Number(lng), Number(lat)])
    })
    adapter = createAmapAdapter({ AMap, map, counter })
  }
  replay.resize()
  await schedule(true)
}

export async function startApp(documentArg, options = {}) {
  cancelRecognition()
  doc = documentArg
  win = options.win || globalThis.window || globalThis
  actions = []
  draft = ''
  scene = null
  lastSig = ''
  ++token
  demoToken = 0
  adapter = null
  map = null
  live = false
  invalidateLookups()
  anchorUi = freshAnchor()
  clearTimeout(timer)
  bindDom()
  attachUi()
  await boot(options)
}

if (globalThis.document && globalThis.document.getElementById && globalThis.document.getElementById('say-form')) {
  startApp(globalThis.document, { win: globalThis.window || globalThis }).catch((e) => {
    const status = globalThis.document.getElementById('status')
    if (status) status.textContent = e && e.message ? e.message : '页面没有准备好。'
  })
}
