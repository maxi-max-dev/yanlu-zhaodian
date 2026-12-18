import { distance } from './geo.js'
import { normalizePoi, normalizeWalk } from './amap-adapter.js'

function toPoint(v) {
  if (Array.isArray(v) && v.length >= 2 && v.every(n => Number.isFinite(Number(n)))) {
    return [Number(v[0]), Number(v[1])]
  }
  return null
}

function placeHit(entry, name, city) {
  const q = String(name || '').trim()
  const c = String(city || '').trim()
  if (!q) return false
  if (c && entry.city && !(String(entry.city).includes(c) || c.includes(String(entry.city)))) return false
  return (entry.keywords || []).some(k => k && (k === q || q.includes(k)))
}

/**
 * 与真实适配器同一个接口，读 fixtures。测试和「回放，未连高德」共用。
 * 调用仍走计数器：上限、间隔、失败不重试由计数器和调用方保证，这里不重试。
 */
export function createFakeAdapter({ fixtures, counter }) {
  if (!fixtures) throw new Error('回放缺少 fixtures')
  if (!counter) throw new Error('回放缺少调用计数器')
  const drawn = []

  async function findPlace(name, city) {
    await counter.acquire()
    const hits = []
    for (const entry of fixtures.placeSearch || []) {
      if (!placeHit(entry, name, city)) continue
      for (const p of entry.pois || []) {
        const n = normalizePoi(p)
        if (n) hits.push(n)
      }
    }
    return hits
  }

  async function searchNearby(keyword, center, radius) {
    await counter.acquire()
    const c = toPoint(center)
    if (!c) throw new Error('周边检索缺少中心点坐标。')
    const out = []
    const limit = Number(radius) + 2
    for (const group of fixtures.nearby || []) {
      if (group.keyword !== keyword) continue
      for (const p of group.pois || []) {
        const n = normalizePoi(p)
        if (!n) continue
        if (distance(c, n.location) <= limit) out.push(n)
      }
    }
    return out
  }

  async function walk(from, to) {
    await counter.acquire()
    const a = toPoint(from), b = toPoint(to)
    if (!a || !b) throw new Error('步行路线缺少起点或终点坐标。')
    let best = null, bestD = 80
    for (const item of fixtures.walking || []) {
      const fa = toPoint(item.from), fb = toPoint(item.to)
      if (!fa || !fb) continue
      const d = distance(fa, a) + distance(fb, b)
      if (d < bestD) { best = item; bestD = d }
    }
    if (!best || !best.routes || !best.routes[0]) return null
    return normalizeWalk(best.routes[0])
  }

  const drawing = {
    ops: drawn,
    clear() { drawn.length = 0 },
    sector(origin, dir, halfAngle, radius, style) {
      const op = { type: 'sector', origin, dir, halfAngle, radius, style: style || null }
      drawn.push(op)
      return op
    },
    band(origin, dir, halfAngle, inner, outer, style) {
      const op = { type: 'band', origin, dir, halfAngle, inner, outer, style: style || null }
      drawn.push(op)
      return op
    },
    circle(center, radius, style) {
      const op = { type: 'circle', center, radius, style: style || null }
      drawn.push(op)
      return op
    },
    polyline(path, style) {
      const op = { type: 'polyline', path, style: style || null }
      drawn.push(op)
      return op
    },
    marker(point, style) {
      const op = { type: 'marker', point, style: style || null }
      drawn.push(op)
      return op
    }
  }

  return {
    findPlace,
    searchNearby,
    walk,
    drawing,
    beginRound() { return counter.startRound() }
  }
}
