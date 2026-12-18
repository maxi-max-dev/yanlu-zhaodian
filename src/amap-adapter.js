import { arcPoints } from './geo.js'

/* amap-adapter.js — 高德 JS API 2.0 的薄适配层
 *
 * 只暴露 4 个 Promise 函数：
 *   findPlace(name, city)                    → 地点检索
 *   searchNearby(keyword, center, radius)    → 周边 POI 检索
 *   walk(from, to)                           → 步行路线（总距离 + steps）
 *   drawing                                  → 画圈/扇形/折线/标记的薄封装
 *
 * 所有高德调用都经过一个计数器：每轮找店上限 12 次、每次页面会话上限 60 次、
 * 相邻调用间隔 ≥300ms、失败不重试。
 */

/* ——— 调用计数器 ——— */

export const LIMITS = {
  perRound: 12,       // 每轮找店上限
  perSession: 60,     // 整个页面会话上限
  minIntervalMs: 300, // 相邻调用最小间隔
  maxWalkRoutes: 4    // 每轮最多条步行路线
}

/* 每轮 12 次的账（窄化一轮最坏情况）：
 *   起点检索 1 + 地标周边 1 + 地标步行核对 4 + 巷段贴路 3 + 品类周边 3 = 12
 * maxWalkRoutes 从 6 降到 4 正是为了让「贴路」挤进这张表。 */

/**
 * 创建一个高德调用计数器。
 * @param {object} opts
 * @param {number} [opts.now] 注入时钟（测试用）
 * @param {number} [opts.sleep] 注入睡眠（测试用）
 */
export function createCallCounter(opts = {}) {
  const now = opts.now || (() => Date.now())
  const sleep = opts.sleep || (ms => new Promise(r => setTimeout(r, ms)))
  let sessionCount = 0
  let roundCount = 0
  let lastAt = -Infinity
  let roundPromise = Promise.resolve()
  const listeners = new Set()

  function notify() {
    for (const fn of listeners) {
      try { fn({ session: sessionCount, round: roundCount }) } catch (e) { /* ignore */ }
    }
  }

  const counter = {
    get sessionCount() { return sessionCount },
    get roundCount() { return roundCount },
    get remaining() { return Math.max(0, LIMITS.perSession - sessionCount) },
    onChange(fn) { listeners.add(fn); fn({ session: sessionCount, round: roundCount }); return () => listeners.delete(fn) },

    /** 开始新一轮找店：重置本轮计数。 */
    startRound() {
      roundCount = 0
      notify()
      return counter
    },

    /**
     * 取得一次调用的许可。超过上限则 reject（不重试）。
     *
     * @param {object} [opts]
     * @param {boolean} [opts.round=true] 是否计入「每轮 12 次」。
     *   false = 用户点击触发的调用（如确认卡详情、逆地理编码）：只吃页面会话的 60 次，
     *   不占用本轮找店的 12 次额度，因为这一轮已经找完了。
     */
    async acquire(opts = {}) {
      const countsRound = opts.round !== false
      if (sessionCount >= LIMITS.perSession) {
        const err = new Error('本次页面会话的高德调用次数已用完（上限 ' + LIMITS.perSession + ' 次），请刷新页面再来一轮。')
        err.code = 'LIMIT_SESSION'
        throw err
      }
      if (countsRound && roundCount >= LIMITS.perRound) {
        const err = new Error('这一轮找店的高德调用次数已用完（上限 ' + LIMITS.perRound + ' 次），请先缩小范围再试。')
        err.code = 'LIMIT_ROUND'
        throw err
      }
      const wait = Math.max(0, LIMITS.minIntervalMs - (now() - lastAt))
      if (wait > 0) await sleep(wait)
      lastAt = now()
      sessionCount++
      if (countsRound) roundCount++
      notify()
      return { session: sessionCount, round: roundCount }
    }
  }
  return counter
}

/* ——— 工具 ——— */

function lngLat(v) {
  if (Array.isArray(v) && v.length >= 2) return { lng: Number(v[0]), lat: Number(v[1]) }
  if (typeof v === 'string') {
    const p = v.split(',').map(x => Number(x.trim()))
    if (p.length >= 2 && p.every(n => Number.isFinite(n))) return { lng: p[0], lat: p[1] }
  }
  if (v && typeof v === 'object' && 'lng' in v && 'lat' in v) return { lng: Number(v.lng), lat: Number(v.lat) }
  return null
}

function toPoint(v) {
  const p = lngLat(v)
  return p ? [p.lng, p.lat] : null
}

const AMAP_ERRORS = {
  '10000': '高德密钥无效或已过期。',
  '10001': '高德密钥无效或已过期。',
  '10003': '高德调用量已达上限。',
  '10004': '高德请求过于频繁。',
  '10005': '高德来源不在 IP 白名单内。',
  '10007': '高德数字签名未通过验证。',
  '10020': '高德每秒调用超出上限。',
  '10021': '高德每秒调用超出上限。'
}

function amapError(info, fallback) {
  const code = info && info.code != null ? String(info.code) : ''
  const msg = AMAP_ERRORS[code] || fallback || '高德请求没有成功，请稍后再试。'
  const err = new Error(msg)
  err.code = code || 'AMAP_ERROR'
  return err
}

/** 把地点结果收成统一字段。失败不在这里重试。 */
export function normalizePoi(p) {
  if (!p) return null
  const location = toPoint(p.location)
  if (!location) return null
  return {
    id: p.id || '',
    name: p.name || '',
    address: p.address || '',
    city: p.cityname || p.city || p.adname || '',
    location,
    type: p.type || ''
  }
}

function stepAction(step) {
  const raw = String((step && (step.action || step.instruction)) || '')
  if (/左转|向左/.test(raw)) return '左转'
  if (/右转|向右/.test(raw)) return '右转'
  if (/直行|向前/.test(raw)) return '直行'
  return raw
}

function parsePolyline(polyline) {
  if (typeof polyline !== 'string' || !polyline.trim()) return []
  const out = []
  for (const piece of polyline.trim().split(';')) {
    if (!piece.trim()) continue
    const parts = piece.trim().split(',')
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const lng = Number(parts[i]), lat = Number(parts[i + 1])
      if (Number.isFinite(lng) && Number.isFinite(lat)) out.push([lng, lat])
    }
  }
  return out
}

function stepPath(step) {
  if (!step) return []
  if (typeof step.polyline === 'string') return parsePolyline(step.polyline)
  if (Array.isArray(step.path)) return step.path.map(toPoint).filter(Boolean)
  return []
}

/** 步行结果：总距离 + steps[{action, distance, path}]。 */
export function normalizeWalk(route) {
  if (!route) return null
  const steps = (route.steps || []).map(s => ({
    action: stepAction(s),
    distance: Number(s.distance) || 0,
    path: stepPath(s)
  }))
  return {
    distance: Number(route.distance) || 0,
    duration: Number(route.time || route.duration) || 0,
    steps
  }
}

/**
 * POI 详情 → 确认卡要用的字段。
 * 高德的扩展信息（business、photos、deep_info）不保证都有，逐个取，取不到就不给。
 */
export function normalizeDetail(p) {
  if (!p) return null
  const biz = p.business || {}
  const photos = p.photos || []
  const first = photos[0] || null
  // 12-18 实测 JS API 2.0 getDetails：rating / opentime2 / open_time 在顶层；旧字段 business.* 作后备
  const r0 = p.rating != null && p.rating !== '' ? p.rating : biz.rating
  const rating = r0 != null && r0 !== '' ? Number(r0) : null
  const openTime = p.opentime2 || p.open_time || biz.opentime_today || biz.opentime_week || ''
  const photo = (first && (first.url || first.imgurl || '') || '').replace(/^http:\/\//, 'https://')
  return {
    id: p.id || '',
    name: p.name || '',
    address: p.address || '',
    tel: p.tel || '',
    rating: Number.isFinite(rating) ? rating : null,
    openTime: String(openTime || ''),
    photo: String(photo || ''),
    location: toPoint(p.location) || null,
    type: p.type || ''
  }
}

/* ——— 真实实现 ——— */

/**
 * 创建一个基于高德 JS API 2.0 的适配器。
 * @param {object} deps
 * @param {object} deps.AMap 高德全局对象
 * @param {object} deps.counter 调用计数器
 */
export function createAmapAdapter({ AMap, counter, map = null }) {
  if (!AMap) throw new Error('高德 JS API 未就绪')

  // 同一页面会话内相同查询只调一次高德：每说一句都会重算整条线索，起点等查询会反复出现
  const memo = new Map()
  function once(name, args, run) {
    const k = name + JSON.stringify(args)
    if (!memo.has(k)) memo.set(k, run().catch(e => { memo.delete(k); throw e }))
    return memo.get(k)
  }

  /** 地点检索：返回匹配的 POI 列表。 */
  function findPlace(name, city) { return once('p', [name, city], () => findPlaceRaw(name, city)) }
  async function findPlaceRaw(name, city) {
    await counter.acquire()
    return new Promise((resolve, reject) => {
      const ps = new AMap.PlaceSearch({ city: city || '', citylimit: !!city, pageSize: 20 })
      ps.search(name, (status, result) => {
        if (status !== 'complete') {
          if (status === 'no_data') return resolve([])
          return reject(amapError(result && result.info, '地点检索没有成功。'))
        }
        const pois = (result && ((result.poiList && result.poiList.pois) || result.pois)) || []
        resolve(pois.map(normalizePoi).filter(Boolean))
      })
    })
  }

  /** 周边 POI 检索：返回以 center 为圆心、radius 米内的 POI。 */
  function searchNearby(keyword, center, radius) { return once('n', [keyword, toPoint(center), radius], () => searchNearbyRaw(keyword, center, radius)) }
  async function searchNearbyRaw(keyword, center, radius) {
    await counter.acquire()
    const c = toPoint(center)
    if (!c) throw new Error('周边检索缺少中心点坐标。')
    return new Promise((resolve, reject) => {
      const ps = new AMap.PlaceSearch({ pageSize: 25, extensions: 'all' })
      ps.searchNearBy(keyword, new AMap.LngLat(c[0], c[1]), radius, (status, result) => {
        if (status !== 'complete') {
          if (status === 'no_data') return resolve([])
          return reject(amapError(result && result.info, '周边检索没有成功。'))
        }
        const pois = (result && ((result.poiList && result.poiList.pois) || result.pois)) || []
        resolve(pois.map(normalizePoi).filter(Boolean))
      })
    })
  }

  /** 步行路线：返回 { distance, steps }。 */
  function walk(from, to) { return once('w', [toPoint(from), toPoint(to)], () => walkRaw(from, to)) }
  async function walkRaw(from, to) {
    await counter.acquire()
    const a = toPoint(from), b = toPoint(to)
    if (!a || !b) throw new Error('步行路线缺少起点或终点坐标。')
    return new Promise((resolve, reject) => {
      const w = new AMap.Walking({ city: '全国', pageSize: 10 })
      w.search(new AMap.LngLat(a[0], a[1]), new AMap.LngLat(b[0], b[1]), (status, result) => {
        if (status !== 'complete') {
          if (status === 'no_data') return resolve(null)
          return reject(amapError(result && result.info, '步行路线没有成功。'))
        }
        const route = result && result.routes && result.routes[0]
        resolve(normalizeWalk(route))
      })
    })
  }

  /**
   * POI 详情（「就是这家」确认卡）。
   * 高德 JS API 2.0：new AMap.PlaceSearch({ extensions: 'all' }).getDetails(id, cb)（12-18 实测方法名带 s）
   * 回调 (status, result) → result.poiList.pois[0]，字段缺不缺都有，取到啥算啥。
   * 用户点击触发：计入页面会话 60 次，不计入本轮 12 次。
   */
  function poiDetail(id) { return once('d', [String(id || '')], () => poiDetailRaw(id)) }
  async function poiDetailRaw(id) {
    if (!id) throw new Error('POI 详情缺少 id。')
    await counter.acquire({ round: false })
    return new Promise((resolve, reject) => {
      const ps = new AMap.PlaceSearch({ pageSize: 1, extensions: 'all' })
      ps.getDetails(String(id), (status, result) => {
        if (status !== 'complete') {
          if (status === 'no_data') return resolve(null)
          return reject(amapError(result && result.info, 'POI 详情没有查到。'))
        }
        const pois = (result && ((result.poiList && result.poiList.pois) || result.pois)) || []
        resolve(normalizeDetail(pois[0]))
      })
    })
  }

  /**
   * 逆地理编码（「这段在哪」）：给还没登记店的巷段报个地址。
   * 高德 JS API 2.0：new AMap.Geocoder().getAddress(lnglat, cb)
   * 回调 (status, result) → result.regeocode.formattedAddress
   */
  function whereIs(point) { return once('g', [toPoint(point)], () => whereIsRaw(point)) }
  async function whereIsRaw(point) {
    const p = toPoint(point)
    if (!p) throw new Error('逆地理编码缺少坐标。')
    await counter.acquire({ round: false })
    return new Promise((resolve, reject) => {
      const g = new AMap.Geocoder({ city: '全国' })
      g.getAddress(new AMap.LngLat(p[0], p[1]), (status, result) => {
        if (status !== 'complete') {
          if (status === 'no_data') return resolve(null)
          return reject(amapError(result && result.info, '逆地理编码没有成功。'))
        }
        const regeocode = result && result.regeocode
        const address = regeocode && (regeocode.formattedAddress || regeocode.address)
        resolve({ address: address || '', location: p })
      })
    })
  }

  /* —— drawing：画圈 / 扇形 / 折线 / 标记 —— */
  const overlays = []
  function add(overlay) {
    if (!overlay) return null
    overlays.push(overlay)
    if (map && map.add) map.add(overlay)
    return overlay
  }
  function clear() {
    if (map && map.remove && overlays.length) map.remove(overlays)
    overlays.length = 0
  }
  const drawing = {
    clear,
    /** 扇形：以 origin 为心、dir 方位、halfAngle 半角、radius 半径。 */
    sector(origin, dir, halfAngle, radius, style = {}) {
      const o = toPoint(origin)
      if (!o) return null
      const poly = new AMap.Polygon({
        path: [o, ...arcPoints(o, dir, halfAngle, radius)],
        strokeColor: style.strokeColor || '#7ec8ff',
        strokeWeight: style.strokeWeight || 2,
        strokeOpacity: style.strokeOpacity ?? 0.8,
        fillColor: style.fillColor || '#7ec8ff',
        fillOpacity: style.fillOpacity ?? 0.12,
        zIndex: style.zIndex ?? 20
      })
      return add(poly)
    },
    /** 环带：外弧 + 内弧。 */
    band(origin, dir, halfAngle, inner, outer, style = {}) {
      const o = toPoint(origin)
      if (!o) return null
      const outerPts = arcPoints(o, dir, halfAngle, outer)
      const innerPts = arcPoints(o, dir, halfAngle, Math.max(inner, 1)).reverse()
      const poly = new AMap.Polygon({
        path: [outerPts, innerPts],
        strokeColor: style.strokeColor || '#7ec8ff',
        strokeWeight: style.strokeWeight || 2,
        strokeOpacity: style.strokeOpacity ?? 0.85,
        fillColor: style.fillColor || '#7ec8ff',
        fillOpacity: style.fillOpacity ?? 0.16,
        zIndex: style.zIndex ?? 20
      })
      return add(poly)
    },
    /** 圆：普通圆形区域。 */
    circle(center, radius, style = {}) {
      const c = toPoint(center)
      if (!c) return null
      const poly = new AMap.Circle({
        center: new AMap.LngLat(c[0], c[1]),
        radius,
        strokeColor: style.strokeColor || '#3b6fd8',
        strokeWeight: style.strokeWeight || 2,
        strokeOpacity: style.strokeOpacity ?? 0.8,
        fillColor: style.fillColor || '#3b6fd8',
        fillOpacity: style.fillOpacity ?? 0.1,
        zIndex: style.zIndex ?? 20
      })
      return add(poly)
    },
    /** 折线：巷段 / 步行路线。 */
    polyline(path, style = {}) {
      const pts = (path || []).map(toPoint).filter(Boolean)
      if (!pts.length) return null
      const poly = new AMap.Polyline({
        path: pts.map(p => new AMap.LngLat(p[0], p[1])),
        strokeColor: style.strokeColor || '#ffb703',
        strokeWeight: style.strokeWeight ?? 5,
        strokeOpacity: style.strokeOpacity ?? 0.9,
        strokeStyle: style.strokeStyle || 'solid',
        strokeDasharray: style.strokeDasharray || null,
        lineJoin: 'round',
        lineCap: 'round',
        zIndex: style.zIndex ?? 30
      })
      return add(poly)
    },
    /** 标记：POI / 起点。 */
    marker(point, style = {}) {
      const p = toPoint(point)
      if (!p) return null
      const mk = new AMap.Marker({
        position: new AMap.LngLat(p[0], p[1]),
        title: style.title || '',
        content: style.content || '<div class="amap-pin"></div>',
        offset: new AMap.Pixel(-10, -10),
        zIndex: style.zIndex ?? 40
      })
      return add(mk)
    }
  }

  return {
    findPlace,
    searchNearby,
    walk,
    poiDetail,
    whereIs,
    drawing,
    beginRound() { return counter.startRound() }
  }
}
