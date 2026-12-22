import { destination, distance, bearing, angleDiff, inBand, inSector, lanePath, polylineMidpoint, distanceToPolyline, polylineBearing, polylineLength, truncatePolyline } from './geo.js'
import { directionBearing, meterTolerance } from './engine.js'
import { LIMITS } from './amap-adapter.js'

export const EMPTY_MESSAGE = '这几条线索没对上，试试撤回一句'
export const LANE_TEXT = '沿这段找，店的位置还没确认'
export const POI_LABEL = '可能是这家'
/* 没有巷口标志时只是范围里的同类店，把握低得多，不能用同一句话 */
export const WIDE_LABEL = '范围里的同类店，没确认'
export const WIDE_PROMPT = '范围里有这几家，再想起巷口有什么能收得更准'
export const APPROX_NOTE = '（近似，未贴路）'

const HALF = 45
const LANE_LEN = 150
const FOOD_RADIUS = 120
const FOOD_BUFFER = 40
const BEARING_TOL = 60
/* 没有巷口标志时，巷口只是按距离估出来的一点，不能再要求店贴着巷段 40 米内。
 * 改为在口述的方向和距离范围里找，按离估计位置的远近最多给 3 家。 */
const MAX_WIDE_POIS = 3
/* 高德周边检索一页 25 条。走得远时从起点搜，近处同类会把名额占满，改为围着估计位置搜。 */
const FAR_METERS = 800

/* 巷段贴路（U2）的三个门槛：
 *   KEEP  巷段最多留到巷长 ×1.3（真实路线比直线长，留点余量但别伸到巷子外头）
 *   MAX   整条路线不超过巷长 ×2.5（太远说明高德把这段路绕开了，不是这条巷子）
 *   DIR   截后首尾方位与转向方向差 ≤60°（方向对不上就别硬贴）
 * 任一条不满足，就退回几何巷段并在 lane 上标 approx: true。 */
const LANE_KEEP_RATIO = 1.3
const LANE_MAX_ROUTE_RATIO = 2.5
const LANE_DIR_TOL = 60

const QUESTIONS = {
  origin: {
    field: 'origin',
    text: '从哪里出来的？',
    chips: [
      { label: '从人民广场出来', say: '从人民广场出来' },
      { label: '从火车站出来', say: '从火车站出来' },
      { label: '起点记不清了', say: '起点记不清了', skip: 'origin' }
    ]
  },
  city: {
    field: 'city',
    text: '这是在哪个城市？',
    chips: [
      { label: '上海市', say: '在上海市' },
      { label: '北京市', say: '在北京市' },
      { label: '杭州市', say: '在杭州市' }
    ]
  },
  direction: {
    field: 'direction',
    text: '出来往哪边走？',
    chips: [
      { label: '往东走', say: '往东走' },
      { label: '往西走', say: '往西走' },
      { label: '方向记不清了', say: '方向记不清了', skip: 'direction' }
    ]
  },
  meters: {
    field: 'meters',
    text: '大概走了多远？',
    chips: [
      { label: '一百米左右', say: '一百米左右' },
      { label: '五百米', say: '五百米' },
      { label: '距离记不清了', say: '距离记不清了', skip: 'meters' }
    ]
  },
  landmark: {
    field: 'landmark',
    text: '巷口有什么标志？',
    chips: [
      { label: '巷口有家药店', say: '巷口有家药店' },
      { label: '巷口有家便利店', say: '巷口有家便利店' },
      { label: '巷口记不清了', say: '巷口记不清了', skip: 'landmark' }
    ]
  },
  turn: {
    field: 'turn',
    text: '然后往左还是往右拐？',
    chips: [
      { label: '左拐', say: '左拐' },
      { label: '右拐', say: '右拐' },
      { label: '左右记不清了', say: '左还是右记不清了', skip: 'turn' }
    ]
  },
  food: {
    field: 'food',
    text: '那家店卖什么？',
    chips: [
      { label: '卖馄饨', say: '好像卖馄饨' },
      { label: '卖面', say: '好像卖面' },
      { label: '卖什么记不清了', say: '卖什么记不清了', skip: 'food' }
    ]
  }
}

function blank() {
  return {
    empty: false,
    message: '',
    ask: null,
    origin: null,
    needChoice: false,
    choices: [],
    sector: null,
    band: null,
    mouths: [],
    lanes: [],
    error: null,
    stopped: false
  }
}

function question(field) {
  return QUESTIONS[field]
}

async function tryCall(scene, adapter, name, ...args) {
  try {
    return await adapter[name](...args)
  } catch (e) {
    scene.stopped = true
    scene.error = e && e.message ? e.message : String(e)
    scene.message = scene.error
    return null
  }
}

function stepBearing(step) {
  const path = step && step.path
  if (!path || path.length < 2) return null
  return bearing(path[0], path[path.length - 1])
}

function firstBearing(walk, from, to) {
  // 整体走向：起点到终点的直线方位。路线开头常有几十米的出站、绕行小段，不代表走向
  if (from && to) return bearing(from, to)
  const steps = walk && walk.steps || []
  for (const s of steps) {
    const b = stepBearing(s)
    if (b != null) return b
  }
  return null
}

function lastBearing(walk, from, to) {
  // 到达方位：取最后一段不短于 100 米的路。巷口地标常在拐角，路线末尾的短段往往已经拐过弯
  const steps = walk && walk.steps || []
  for (let i = steps.length - 1; i >= 0; i--) {
    if ((steps[i].distance || 0) < 100) continue
    const b = stepBearing(steps[i])
    if (b != null) return b
  }
  for (let i = steps.length - 1; i >= 0; i--) {
    const b = stepBearing(steps[i])
    if (b != null) return b
  }
  if (from && to) return bearing(from, to)
  return null
}

function fail(scene) {
  scene.empty = true
  scene.message = EMPTY_MESSAGE
  scene.mouths = []
  scene.lanes = []
  return scene
}

/**
 * 巷段贴真实道路（U2）。
 *
 * 巷口 → 几何巷段终点 走一条高德步行路线，把 steps 的 path 依次拼成整条路线，
 * 从起点起按累计长度截到 laneLen×1.3 米，得到贴着真实街道的巷段。
 *
 * 接受条件（缺一不可）：
 *   1. 路线存在，且拼出来的点至少两个
 *   2. 整条路线总距离 ≤ laneLen×2.5（绕太远说明高德把这段路绕开了，不是这条巷子）
 *   3. 截后路线首尾方位与转向方向相差 ≤60°（方向对不上就别硬贴）
 *
 * 不满足就返回 null，调用方退回几何巷段并标 approx: true。
 */
export function stickToRoad(walked, built, laneLen) {
  if (!walked || !walked.steps || !walked.steps.length) return null
  const raw = []
  for (const step of walked.steps) {
    for (const p of step.path || []) {
      if (!p) continue
      if (raw.length && raw[raw.length - 1][0] === p[0] && raw[raw.length - 1][1] === p[1]) continue
      raw.push(p)
    }
  }
  if (raw.length < 2) return null
  const total = walked.distance || polylineLength(raw)
  if (total > laneLen * LANE_MAX_ROUTE_RATIO) return null
  const path = truncatePolyline(raw, laneLen * LANE_KEEP_RATIO)
  if (path.length < 2) return null
  const dir = polylineBearing(path)
  if (dir == null) return null
  if (angleDiff(dir, built.bearing) > LANE_DIR_TOL) return null
  return { path, bearing: dir }
}

/**
 * 按已有线索缩小。缺一项就停下来问一项。对不上就空，不用最近的店顶上。
 */
const WALK_DETOUR = 1.25

export async function narrow(clues, adapter, opts = {}) {
  const scene = blank()
  if (adapter && typeof adapter.beginRound === 'function') adapter.beginRound()
  clues = clues || {}
  // 嘴上说「忘了」和点「记不清」按钮等价：已知是空，就不再追问
  const skips = { ...(opts.skips || {}) }
  for (const f of ['origin', 'direction', 'meters', 'landmark', 'turn', 'food']) {
    if (clues[f + 'Known'] && clues[f] == null) skips[f] = true
  }

  if (!clues.origin) {
    if (!skips.origin) scene.ask = question('origin')
    else scene.message = '没有起点，地图还没法缩小。'
    return scene
  }
  if (!clues.city && !skips.city) {
    scene.ask = question('city')
    return scene
  }

  let places = []
  const chosen = opts.chosen
  if (chosen && chosen.location && chosen.originName === clues.origin) {
    places = [chosen]
  } else {
    places = await tryCall(scene, adapter, 'findPlace', clues.origin, clues.city || '')
    if (scene.stopped) return scene
    places = places || []
  }
  if (!places.length) return fail(scene)
  if (places.length > 1) {
    scene.needChoice = true
    scene.choices = places
    scene.ask = {
      field: 'place',
      text: '有几个同名地点，点一个。',
      chips: places.slice(0, 6).map(p => ({
        label: p.name + ' · ' + (p.address || '地址未标'),
        choose: p
      }))
    }
    return scene
  }

  const origin = places[0]
  scene.origin = origin
  const center = origin.location
  const hasDir = !!clues.direction
  const dir = hasDir ? directionBearing(clues.direction) : 0
  const half = hasDir ? HALF : 180

  if (!hasDir && !skips.direction) {
    scene.ask = question('direction')
    return scene
  }
  if (hasDir) {
    const preview = clues.meters != null ? clues.meters + meterTolerance(clues.meters) : 700
    scene.sector = { center, dir, half: HALF, radius: preview }
  }

  if (clues.meters == null && !skips.meters) {
    scene.ask = question('meters')
    return scene
  }

  let inner = 0, outer = 700, tol = 0
  if (clues.meters != null) {
    tol = meterTolerance(clues.meters)
    // 口述的是步行距离；直线距离通常更短，内圈放宽到 60%
    inner = Math.max(0, Math.min(clues.meters - tol, clues.meters * 0.6))
    outer = clues.meters + tol
    scene.band = { center, dir, half, inner, outer }
  }

  if (!clues.landmark && !skips.landmark) {
    scene.ask = question('landmark')
    return scene
  }

  let verified = []
  let unmatched = false
  // 口述的是步行距离，画在地图上要折成直线
  const guess = hasDir && clues.meters != null ? destination(center, dir, clues.meters / WALK_DETOUR) : null
  const virtual = () => [{
    poi: { id: 'virtual-mouth', name: '估计的巷口', address: '', location: guess },
    walk: null,
    arrival: dir,
    virtual: true
  }]
  if (clues.landmark) {
    const far = guess && clues.meters > FAR_METERS
    const radius = far ? Math.round(clues.meters * 0.8) : (clues.meters != null ? clues.meters : 800) + 300
    const found = await tryCall(scene, adapter, 'searchNearby', clues.landmark, far ? guess : center, radius)
    if (scene.stopped) return scene
    const inside = (found || []).filter(p => p.location && inZone(p.location))
    inside.sort((a, b) => {
      // 步行距离通常是直线的 1.2–1.3 倍：按「直线×1.25」与口述距离之差排序，只核对前 4 个
      const da = clues.meters == null ? 0 : Math.abs(distance(center, a.location) * WALK_DETOUR - clues.meters)
      const db = clues.meters == null ? 0 : Math.abs(distance(center, b.location) * WALK_DETOUR - clues.meters)
      return da - db || String(a.id).localeCompare(String(b.id))
    })
    const take = inside.slice(0, LIMITS.maxWalkRoutes)
    for (const poi of take) {
      const walked = await tryCall(scene, adapter, 'walk', center, poi.location)
      if (scene.stopped) return scene
      if (!walked) continue
      if (clues.meters != null && Math.abs(walked.distance - clues.meters) > tol) continue
      if (hasDir) {
        const b0 = firstBearing(walked, center, poi.location)
        if (b0 == null || angleDiff(b0, dir) > BEARING_TOL) continue
      }
      const arrival = lastBearing(walked, center, poi.location)
      if (arrival == null) continue
      verified.push({ poi, walk: walked, arrival })
    }
    if (!verified.length) {
      // 标志没对上：只画估计的巷段，不给店名
      if (!guess) return fail(scene)
      unmatched = true
      verified = virtual()
    }
  } else if (guess) {
    verified = virtual()
  } else {
    // 方向或距离缺一样，又没有标志，估不出巷口在哪；不默认朝北画
    scene.message = (hasDir ? '还缺一个大概距离' : '还缺一个方向') + '，或者巷口的标志，巷段没法画。'
    return scene
  }

  verified.sort((a, b) => {
    const da = a.walk ? Math.abs(a.walk.distance - (clues.meters || 0)) : 0
    const db = b.walk ? Math.abs(b.walk.distance - (clues.meters || 0)) : 0
    return da - db
  })
  verified = verified.slice(0, 3)
  scene.mouths = verified.map(v => ({
    id: v.poi.id,
    name: v.poi.name,
    address: v.poi.address || '',
    location: v.poi.location
  }))

  if (!clues.turn && !skips.turn) {
    scene.ask = question('turn')
    return scene
  }

  const turn = clues.turn || null
  scene.lanes = []
  for (const v of verified) {
    const built = lanePath(v.poi.location, v.arrival, FOOD_BUFFER, LANE_LEN, turn)
    // 巷段贴路：先算几何巷段拿终点，再问高德从巷口到终点怎么走，裁成巷段那一截。
    // walk 失败 / 绕太远 / 方向对不上 → 退回几何巷段，标 approx: true。
    let path = built.path
    let approx = false
    const walked = await tryCall(scene, adapter, 'walk', v.poi.location, built.path[built.path.length - 1])
    if (scene.stopped) return scene
    const stuck = walked ? stickToRoad(walked, built, LANE_LEN) : null
    if (stuck) path = stuck.path
    else approx = true
    scene.lanes.push({
      id: 'lane-' + v.poi.id + '-' + (turn || '直'),
      mouthId: v.poi.id,
      name: v.poi.name,
      path,
      bearing: built.bearing,
      approx,
      wide: !!v.virtual && !unmatched,
      note: unmatched ? '（「' + clues.landmark + '」没对上，按距离估的）' : v.virtual ? '（没有巷口标志，按距离估的）' : '',
      text: LANE_TEXT,
      pois: []
    })
  }

  if (unmatched) return scene

  if (!clues.food && !skips.food) {
    scene.ask = question('food')
    return scene
  }
  if (!clues.food) return scene

  for (const lane of scene.lanes) {
    if (lane.wide) {
      const radius = Math.round(Math.min(500, Math.max(200, clues.meters * 0.4)))
      const found = await tryCall(scene, adapter, 'searchNearby', clues.food, guess, radius)
      if (scene.stopped) return scene
      const hits = (found || []).filter(p => p.location && inZone(p.location) &&
        (!turn || distanceToPolyline(p.location, lane.path) <= FOOD_BUFFER ||
          angleDiff(bearing(guess, p.location), lane.bearing) <= 90))
      hits.sort((a, b) => distance(guess, a.location) - distance(guess, b.location))
      lane.pois = hits.slice(0, MAX_WIDE_POIS).map(p => toCandidate(p, lane))
      continue
    }
    const mid = polylineMidpoint(lane.path)
    if (!mid) continue
    const found = await tryCall(scene, adapter, 'searchNearby', clues.food, mid, FOOD_RADIUS)
    if (scene.stopped) return scene
    const hits = (found || []).filter(p => p.location && distanceToPolyline(p.location, lane.path) <= FOOD_BUFFER)
    lane.pois = hits.map(p => toCandidate(p, lane))
  }
  return scene

  function toCandidate(p, lane) {
    return { id: p.id, name: p.name, address: p.address || '', location: p.location, label: lane.wide ? WIDE_LABEL : POI_LABEL, laneId: lane.id }
  }

  function inZone(point) {
    if (clues.meters != null) return inBand(point, center, dir, half, inner, outer)
    if (hasDir) return inSector(point, center, dir, HALF, 1100)
    return distance(center, point) <= 1100
  }
}

export function applyExclusions(scene, excluded) {
  const ids = new Set(excluded || [])
  if (!scene) return scene
  const lanes = []
  for (const lane of scene.lanes || []) {
    if (ids.has(lane.id)) continue
    const pois = (lane.pois || []).filter(p => !ids.has(p.id))
    lanes.push({ ...lane, pois, text: pois.length ? lane.text : LANE_TEXT })
  }
  const mouths = (scene.mouths || []).filter(m => !ids.has(m.id))
  return { ...scene, lanes, mouths }
}

export function sceneGraphics(scene) {
  const markers = []
  const polylines = []
  if (!scene) return { sector: null, band: null, polylines, markers }
  if (scene.origin && scene.origin.location) {
    markers.push({ kind: 'origin', id: scene.origin.id, location: scene.origin.location, title: scene.origin.name || '起点' })
  }
  for (const m of scene.mouths || []) {
    markers.push({ kind: 'mouth', id: m.id, location: m.location, title: m.name || '巷口' })
  }
  for (const lane of scene.lanes || []) {
    polylines.push({ kind: 'lane', id: lane.id, path: lane.path })
    for (const p of lane.pois || []) {
      markers.push({ kind: 'poi', id: p.id, location: p.location, title: p.name, label: p.label })
    }
  }
  return { sector: scene.sector, band: scene.band, polylines, markers }
}

/** 巷段中点：贴路之后用来算（品类搜索、「这段在哪」的逆地理编码都看这个点）。 */
export function laneMidpoint(lane) {
  if (!lane) return null
  return polylineMidpoint(lane.path)
}

/**
 * 高德 URI 调起步行导航：
 * https://uri.amap.com/navigation?to=<lng>,<lat>,<name>&mode=walk&callnative=1&src=yanlu-zhaodian
 * 店名要 encodeURIComponent，否则「巷里馄饨·总店」这种会把参数拆开。
 */
export function walkNavUrl(location, name) {
  if (!location || location.length < 2) return ''
  const lng = Number(location[0]), lat = Number(location[1])
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return ''
  const label = encodeURIComponent(String(name || ''))
  return 'https://uri.amap.com/navigation?to=' + lng + ',' + lat + ',' + label +
    '&mode=walk&callnative=1&src=yanlu-zhaodian'
}
