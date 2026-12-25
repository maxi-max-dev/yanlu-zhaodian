/* 未收录的店：先点最后一个能确定的真实地标，再按选定方向做短距离推测。
 * 不默认跨街，估计巷口不能当已知地标，推测点没有店名、不能导航。
 */

import { bearing, destination, distance, angleDiff } from './geo.js'
import { walkNavUrl } from './narrow.js'

export const DEFAULT_OFFSET_M = 20
export const OFFSET_PRESETS = [10, 20, 40]
export const MAX_OFFSET_M = 1000

const SIDES = { 东: 90, 南: 180, 西: 270, 北: 0, 东南: 135, 东北: 45, 西南: 225, 西北: 315 }
const FOOD_TERM = /(馄饨|云吞|抄手|扁食|米粉|米线|螺蛳粉|炒粉|汤粉|包子|馒头|小笼|生煎|奶茶|咖啡|拉面|面条|牛肉面|小面|小卖部|杂货)(摊|店|铺|馆)?/g
const RELATION = /斜对面|对面|旁边|边上|隔壁/g
const UNLISTED = /没招牌|没有招牌|无招牌|没收录|没被收录|未收录|没搜到|搜不到|地图上没有|地图没有|地图没收录|高德没有|高德没收录|没在地图/

export function validLocation(loc) {
  if (!Array.isArray(loc) || loc.length < 2) return null
  const lng = loc[0], lat = loc[1]
  if (typeof lng !== 'number' || typeof lat !== 'number') return null
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null
  return [lng, lat]
}

export function formatGcj(loc) {
  const p = validLocation(loc)
  if (!p) return ''
  return p[0].toFixed(6) + ',' + p[1].toFixed(6)
}

/** 方位词或已是角度。记不清、空、到达方位都不算已选方向。 */
export function resolveBearing(side) {
  if (typeof side === 'number' && Number.isFinite(side)) return ((side % 360) + 360) % 360
  if (typeof side !== 'string') return null
  const name = side.trim()
  if (!name || name === '记不清') return null
  return Object.prototype.hasOwnProperty.call(SIDES, name) ? SIDES[name] : null
}

export function parseMetres(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const m = String(value ?? '').trim().match(/^([0-9]+(?:\.[0-9]+)?)\s*(米|m)?$/i)
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

/**
 * 从已确认的点沿方向推 metres 米。
 * 没有方向就不出点（arrival 只是来向，不能拿来当跨街方向）。
 */
export function inferOffset(location, opts = {}) {
  const loc = validLocation(location)
  if (!loc) return { point: null, reason: 'bad-coord', bearing: null, metres: null }
  const deg = resolveBearing(opts.side != null ? opts.side : opts.bearing)
  if (deg == null) return { point: null, reason: 'no-direction', bearing: null, metres: null }
  const metres = parseMetres(opts.metres)
  if (metres == null || metres <= 0 || metres > MAX_OFFSET_M) {
    return { point: null, reason: 'bad-distance', bearing: deg, metres: null }
  }
  return { point: destination(loc, deg, metres), reason: '', bearing: deg, metres }
}

export function bearingFromClick(anchorLoc, clickLoc) {
  const a = validLocation(anchorLoc)
  const b = validLocation(clickLoc)
  if (!a || !b) return { bearing: null, reason: 'bad-coord' }
  if (distance(a, b) < 2) return { bearing: null, reason: 'same-point' }
  return { bearing: bearing(a, b), reason: '' }
}

export function sideLabel(side) {
  const deg = resolveBearing(side)
  if (deg == null) return ''
  if (typeof side === 'string' && SIDES[side.trim()] != null) return side.trim()
  const names = [['北', 0], ['东北', 45], ['东', 90], ['东南', 135], ['南', 180], ['西南', 225], ['西', 270], ['西北', 315]]
  let best = names[0], diff = 999
  for (const n of names) {
    const d = angleDiff(deg, n[1])
    if (d < diff) { diff = d; best = n }
  }
  return '地图上点的方向（约' + best[0] + '）'
}

export function readRelation(text) {
  const s = String(text || '')
  let last = null
  let m
  const re = new RegExp(RELATION.source, 'g')
  while ((m = re.exec(s))) last = m[0] === '对面' || m[0] === '斜对面' ? '对面' : '旁边'
  return last
}

export function readUnlisted(text) {
  return UNLISTED.test(String(text || ''))
}

export function readFoodTerm(text) {
  const s = String(text || '')
  let last = null
  let m
  const re = new RegExp(FOOD_TERM.source, 'g')
  while ((m = re.exec(s))) last = m[0]
  return last
}

/** 只补缺字段。readClues 已经给出的 relation / unlisted / foodTerm 以它为准。 */
export function enrichClues(clues, text) {
  const src = clues || {}
  const c = { ...src }
  if (!Object.prototype.hasOwnProperty.call(src, 'relation')) c.relation = readRelation(text)
  else if (c.relation !== '对面' && c.relation !== '旁边') c.relation = null
  if (!Object.prototype.hasOwnProperty.call(src, 'unlisted')) c.unlisted = readUnlisted(text)
  else c.unlisted = c.unlisted === true
  if (!Object.prototype.hasOwnProperty.call(src, 'foodTerm')) c.foodTerm = readFoodTerm(text)
  return c
}

export function wantsAnchor(clues) {
  if (!clues) return false
  return clues.unlisted === true || clues.relation === '对面' || clues.relation === '旁边'
}

/** 未收录 / 对面 / 旁边：不追问转向和品类。有地标时也不强迫先答方向和距离。 */
export function shouldHoldQuestion(clues, field, scene) {
  if (!wantsAnchor(clues)) return false
  if (field === 'turn' || field === 'food') return true
  if (field === 'direction' || field === 'meters') {
    return !!(clues.landmark && scene && scene.origin && scene.origin.location && !scene.needChoice)
  }
  return false
}

export function isVirtualPoi(p) {
  if (!p) return true
  if (p.virtual === true) return true
  const id = String(p.id || '')
  if (id === 'virtual-mouth' || id.startsWith('virtual')) return true
  if (/估计/.test(String(p.name || ''))) return true
  return false
}

/**
 * 可供点选的真实地标。优先用 scene.anchorOptions。
 * 没有真实地标时只留起点，不把估计巷口算进去。同名保留多条，靠地址区分。
 */
export function listAnchors(scene, nearby) {
  const sceneObj = scene || {}
  const provided = Array.isArray(sceneObj.anchorOptions)
    ? sceneObj.anchorOptions.filter(p => !isVirtualPoi(p))
    : null
  let rows = provided ? provided : (sceneObj.mouths || []).filter(p => !isVirtualPoi(p))
  if (!rows.length) rows = (nearby || []).filter(p => !isVirtualPoi(p))
  const out = []
  for (const p of rows) {
    const loc = validLocation(p.location)
    if (!loc) continue
    const id = String(p.id || '')
    const address = p.address || ''
    if (out.some(x => x.id === id && x.address === address)) continue
    out.push({
      id: id || ('loc-' + out.length),
      name: p.name || '未命名',
      address,
      location: loc,
      arrival: typeof p.arrival === 'number' && Number.isFinite(p.arrival) ? p.arrival : null,
      role: 'landmark'
    })
  }
  if (!out.length && sceneObj.origin && !isVirtualPoi(sceneObj.origin)) {
    const loc = validLocation(sceneObj.origin.location)
    if (loc) {
      out.push({
        id: String(sceneObj.origin.id || 'origin'),
        name: sceneObj.origin.name || '起点',
        address: sceneObj.origin.address || '',
        location: loc,
        arrival: null,
        role: 'origin'
      })
    }
  }
  return out
}

export function pickLabel(item) {
  if (!item) return '点这个地点'
  if (item.role === 'origin') return '先到这个起点'
  if (/药/.test(item.name || '')) return '是这家药店'
  return '是这家：' + (item.name || '这个地点')
}

export function freshAnchor() {
  return {
    open: false,
    manual: false,
    selectedId: null,
    side: null,
    metres: DEFAULT_OFFSET_M,
    forgotten: false,
    pickOnMap: false
  }
}

/** 新线索、重来、撤回、排除清掉推测；换一个地标也清掉方向和距离。 */
export function nextAnchorState(state, action, value) {
  const base = { ...freshAnchor(), ...(state || {}) }
  if (action === 'reset' || action === 'say' || action === 'undo' || action === 'exclude') return freshAnchor()
  if (action === 'select') {
    return {
      ...base,
      open: true,
      selectedId: value == null ? null : String(value),
      side: null,
      metres: DEFAULT_OFFSET_M,
      forgotten: false,
      pickOnMap: false
    }
  }
  if (action === 'forget') return { ...base, forgotten: true, side: null, pickOnMap: false }
  if (action === 'side') return { ...base, forgotten: false, side: value, pickOnMap: false, metres: base.metres || DEFAULT_OFFSET_M }
  if (action === 'metres') {
    const metres = parseMetres(value)
    if (metres == null || metres <= 0 || metres > MAX_OFFSET_M) return base
    return { ...base, metres }
  }
  if (action === 'pick') return { ...base, pickOnMap: true, forgotten: false }
  return base
}

export function markerTitle(kind, name, replay) {
  if (kind === 'guess') return replay ? '模拟推测点（非实测）' : '推测点（非实测）'
  if (kind === 'anchor') return (replay ? '模拟 · ' : '') + (name || '地标')
  return name || ''
}

export function anchorGraphics(item, guess, replay) {
  const markers = []
  if (item && validLocation(item.location)) {
    markers.push({
      kind: 'anchor',
      id: 'anchor:' + item.id,
      location: item.location,
      title: markerTitle('anchor', item.name, replay)
    })
  }
  const g = validLocation(guess)
  if (g) {
    markers.push({
      kind: 'guess',
      id: 'guess',
      location: g,
      title: markerTitle('guess', '', replay)
    })
  }
  const focus = []
  if (item && validLocation(item.location)) focus.push(item.location)
  if (g) focus.push(g)
  return { markers, focus }
}

/** 步行导航只给已确认的真实地标。回放和推测点都不给链接。 */
export function landmarkNav(location, name, replay) {
  if (replay) return { href: '', note: '回放是模拟点，不能导航。' }
  const href = walkNavUrl(location, name)
  if (!href) return { href: '', note: '这个点的坐标无效，不能导航。' }
  return { href, note: '' }
}

export function guessNav() {
  return { href: '', note: '推测点不是实测位置，不能导航。' }
}
