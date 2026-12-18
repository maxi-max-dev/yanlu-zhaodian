/* geo.js — 地理计算：距离、方位角、扇形 / 环带 / 折线的几何判定
 * 坐标一律为 [lng, lat]（高德 GCJ-02 经度在前）。
 * 内部用局部平面近似（米），在几百米范围内足够精确。
 */

export const METRES_PER_DEGREE = Math.PI * 6371000 / 180

/** 局部平面：以 origin 为原点的米制坐标 [x东, y北]。 */
export function project(origin, point) {
  const lng = point[0], lat = point[1]
  const olng = origin[0], olat = origin[1]
  return [
    (lng - olng) * METRES_PER_DEGREE * Math.cos(olat * Math.PI / 180),
    (lat - olat) * METRES_PER_DEGREE
  ]
}

/** 两点直线距离（米）。 */
export function distance(a, b) {
  const dx = (a[0] - b[0]) * METRES_PER_DEGREE * Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180)
  const dy = (a[1] - b[1]) * METRES_PER_DEGREE
  return Math.hypot(dx, dy)
}

/** 从 a 到 b 的方位角（度，正北 0，顺时针）。 */
export function bearing(a, b) {
  const dx = (b[0] - a[0]) * METRES_PER_DEGREE * Math.cos(((a[1] + b[1]) / 2) * Math.PI / 180)
  const dy = (b[1] - a[1]) * METRES_PER_DEGREE
  return (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360
}

/** 两个方位角之间的最小夹角（0–180）。 */
export function angleDiff(a, b) {
  const d = Math.abs(((a - b) % 360 + 540) % 360 - 180)
  return d
}

/** 方位角 → 单位向量 [东, 北]。 */
export function bearingVector(deg) {
  const r = deg * Math.PI / 180
  return [Math.sin(r), Math.cos(r)]
}

/** 从 origin 沿方位角走 metres 米，得到 [lng, lat]。 */
export function destination(origin, deg, metres) {
  const [east, north] = bearingVector(deg)
  const cos = Math.cos(origin[1] * Math.PI / 180)
  return [
    origin[0] + east * metres / METRES_PER_DEGREE / cos,
    origin[1] + north * metres / METRES_PER_DEGREE
  ]
}

/** 扇形外弧上的点，不含圆心。 */
export function arcPoints(origin, dir, halfAngle, radius, steps = 24) {
  const pts = []
  const start = dir - halfAngle
  const span = halfAngle * 2
  const r = Math.max(0, radius)
  for (let i = 0; i <= steps; i++) pts.push(destination(origin, start + span * i / steps, r))
  return pts
}

/**
 * 点是否落在「以 origin 为心、方向 dir（度）、半角 halfAngle（度）、半径 radius」的扇形内。
 */
export function inSector(point, origin, dir, halfAngle, radius) {
  const d = distance(origin, point)
  if (d > radius) return false
  if (d < 1e-6) return true
  return angleDiff(bearing(origin, point), dir) <= halfAngle
}

/**
 * 点是否落在环带内：到 origin 的直线距离在 [inner, outer] 之间，且方位在扇形内。
 */
export function inBand(point, origin, dir, halfAngle, inner, outer) {
  const d = distance(origin, point)
  if (d < inner || d > outer) return false
  if (d < 1e-6) return true
  return angleDiff(bearing(origin, point), dir) <= halfAngle
}

/** 折线上距 point 最近的线段距离（米）。 */
export function distanceToPolyline(point, path) {
  if (!path || path.length === 0) return Infinity
  if (path.length === 1) return distance(path[0], point)
  let best = Infinity
  for (let i = 0; i < path.length - 1; i++) {
    const a = project(path[i], path[i + 1])
    const b = project(path[i + 1], path[i + 1])
    const p = project(path[i], point)
    const dx = b[0] - a[0], dy = b[1] - a[1]
    const len2 = dx * dx + dy * dy
    let t = len2 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0
    t = Math.max(0, Math.min(1, t))
    const cx = a[0] + t * dx, cy = a[1] + t * dy
    best = Math.min(best, Math.hypot(p[0] - cx, p[1] - cy))
  }
  return best
}

/** 折线中点（按折线累计长度的一半处取点）。 */
export function polylineMidpoint(path) {
  if (!path || !path.length) return null
  if (path.length === 1) return path[0]
  const segs = []
  let total = 0
  for (let i = 0; i < path.length - 1; i++) {
    const d = distance(path[i], path[i + 1])
    segs.push(d)
    total += d
  }
  if (!total) return path[0]
  let acc = 0
  for (let i = 0; i < segs.length; i++) {
    if (acc + segs[i] >= total / 2) {
      const t = (total / 2 - acc) / (segs[i] || 1)
      const [x0, y0] = project(path[i], path[i + 1])
      const [x1, y1] = project(path[i + 1], path[i + 1])
      const mx = x0 + (x1 - x0) * t, my = y0 + (y1 - y0) * t
      return [path[i][0] + (path[i + 1][0] - path[i][0]) * t,
        path[i][1] + (path[i + 1][1] - path[i][1]) * t]
    }
    acc += segs[i]
  }
  return path[path.length - 1]
}

/**
 * 以 point 为心、半径 radius、方向 dir、长度 length 的一段折线（用于画「巷段」）。
 * 起点略退后（回头一小段），像真的巷口那样拐进去。
 */
export function lanePath(point, arrivalBearing, radius, length, turn) {
  const dir = turn === '右' ? (arrivalBearing + 90) % 360
    : turn === '左' ? (arrivalBearing + 270) % 360
      : arrivalBearing
  const v = bearingVector(dir)
  const back = bearingVector((arrivalBearing + 180) % 360)
  const p0 = [
    point[0] + back[0] * 25 / METRES_PER_DEGREE / Math.cos(point[1] * Math.PI / 180),
    point[1] + back[1] * 25 / METRES_PER_DEGREE
  ]
  const mid = [
    point[0] + v[0] * (length * 0.55) / METRES_PER_DEGREE / Math.cos(point[1] * Math.PI / 180),
    point[1] + v[1] * (length * 0.55) / METRES_PER_DEGREE
  ]
  const end = [
    point[0] + v[0] * length / METRES_PER_DEGREE / Math.cos(point[1] * Math.PI / 180),
    point[1] + v[1] * length / METRES_PER_DEGREE
  ]
  return { path: [p0, mid, end], bearing: dir, radius }
}

/** 折线的方位角（首尾连线）。 */
export function polylineBearing(path) {
  if (!path || path.length < 2) return null
  return bearing(path[0], path[path.length - 1])
}

/** 折线的总长（米）。 */
export function polylineLength(path) {
  if (!path || path.length < 2) return 0
  let total = 0
  for (let i = 0; i < path.length - 1; i++) total += distance(path[i], path[i + 1])
  return total
}

/**
 * 按累计长度截断折线：从起点起保留 maxMetres 米，最后一段按比例插值。
 * 用于把一条完整步行路线裁成巷段那一截。
 */
export function truncatePolyline(path, maxMetres) {
  if (!path || !path.length) return []
  if (path.length === 1) return [path[0]]
  let acc = 0
  const out = [path[0]]
  for (let i = 0; i < path.length - 1; i++) {
    const seg = distance(path[i], path[i + 1])
    if (acc + seg <= maxMetres) {
      acc += seg
      out.push(path[i + 1])
      continue
    }
    // 这一段超出预算，按比例切一个点
    const remain = maxMetres - acc
    const t = seg > 0 ? remain / seg : 0
    out.push([
      path[i][0] + (path[i + 1][0] - path[i][0]) * t,
      path[i][1] + (path[i + 1][1] - path[i][1]) * t
    ])
    return out
  }
  return out
}

/** 把角度差换算成「顺时针为正」的转角：右转为正。 */
export function signedTurn(from, to) {
  let d = ((to - from) % 360 + 360) % 360
  if (d > 180) d -= 360
  return d
}
