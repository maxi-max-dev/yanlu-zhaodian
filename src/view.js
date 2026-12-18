import { project, arcPoints } from './geo.js'

/** 回放地图：只画线索几何，不画虚构街道底图。 */
export function mountReplay(canvas, onPick) {
  const ctx = canvas.getContext('2d')
  let graphics = null
  let screenMarkers = []

  function resize() {
    const rect = canvas.getBoundingClientRect()
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const w = Math.max(1, Math.round(rect.width * dpr))
    const h = Math.max(1, Math.round(rect.height * dpr))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    draw()
  }

  function setGraphics(g) {
    graphics = g || { markers: [], polylines: [] }
    draw()
  }

  function pointsOf(g) {
    const pts = []
    for (const m of g.markers || []) if (m.location) pts.push(m.location)
    for (const line of g.polylines || []) for (const p of line.path || []) if (p) pts.push(p)
    if (g.band && g.band.center) {
      pts.push(...arcPoints(g.band.center, g.band.dir, g.band.half, g.band.outer, 16))
    } else if (g.sector && g.sector.center) {
      pts.push(g.sector.center)
      pts.push(...arcPoints(g.sector.center, g.sector.dir, g.sector.half, g.sector.radius, 16))
    }
    return pts
  }

  function draw() {
    const w = canvas.width
    const h = canvas.height
    screenMarkers = []
    if (!w || !h) return
    const dpr = w / Math.max(1, canvas.getBoundingClientRect().width)
    ctx.setTransform(1, 0, 0, 1, 0, 0)
    ctx.fillStyle = '#102033'
    ctx.fillRect(0, 0, w, h)
    const g = graphics
    const pts = g ? pointsOf(g) : []
    ctx.fillStyle = '#8ea4b8'
    ctx.font = `${Math.round(15 * dpr)}px "Iowan Old Style", Palatino, "Songti SC", serif`
    if (!pts.length) {
      ctx.fillText('说一个起点，地图从那里开始收。', 28 * dpr, 48 * dpr)
      return
    }
    const anchor = pts[0]
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of pts) {
      const [x, y] = project(anchor, p)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minY = Math.min(minY, y)
      maxY = Math.max(maxY, y)
    }
    const pad = 52 * dpr
    const spanX = Math.max(80, maxX - minX)
    const spanY = Math.max(80, maxY - minY)
    const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanY)
    const toXY = (lnglat) => {
      const [x, y] = project(anchor, lnglat)
      return [pad + (x - minX) * scale, h - pad - (y - minY) * scale]
    }
    const trace = (lnglats) => {
      lnglats.forEach((p, i) => {
        const [x, y] = toXY(p)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      })
    }

    if (g.band) {
      const outer = arcPoints(g.band.center, g.band.dir, g.band.half, g.band.outer, 28)
      const inner = arcPoints(g.band.center, g.band.dir, g.band.half, Math.max(g.band.inner, 1), 28).reverse()
      ctx.beginPath()
      trace(outer)
      trace(inner)
      ctx.closePath()
      ctx.fillStyle = 'rgba(126, 200, 255, 0.16)'
      ctx.strokeStyle = '#7ec8ff'
      ctx.lineWidth = 2 * dpr
      ctx.fill()
      ctx.stroke()
    } else if (g.sector) {
      const arc = arcPoints(g.sector.center, g.sector.dir, g.sector.half, g.sector.radius, 28)
      ctx.beginPath()
      const [sx, sy] = toXY(g.sector.center)
      ctx.moveTo(sx, sy)
      trace(arc)
      ctx.closePath()
      ctx.fillStyle = 'rgba(126, 200, 255, 0.12)'
      ctx.strokeStyle = '#7ec8ff'
      ctx.lineWidth = 2 * dpr
      ctx.fill()
      ctx.stroke()
    }

    for (const line of g.polylines || []) {
      if (!line.path || line.path.length < 2) continue
      ctx.beginPath()
      trace(line.path)
      ctx.strokeStyle = '#ffb703'
      ctx.lineWidth = 5 * dpr
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.stroke()
    }

    const kindColor = { origin: '#f4f7fb', mouth: '#d7c4a3', poi: '#ff6b4a' }
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const m of g.markers || []) {
      if (!m.location) continue
      const [x, y] = toXY(m.location)
      screenMarkers.push({ id: m.id, kind: m.kind, title: m.title, x: x / dpr, y: y / dpr })
      ctx.beginPath()
      ctx.fillStyle = kindColor[m.kind] || '#fff'
      ctx.arc(x, y, (m.kind === 'poi' ? 7 : 5) * dpr, 0, Math.PI * 2)
      ctx.fill()
      if (m.title) {
        ctx.fillStyle = '#e7eef6'
        ctx.font = `${Math.round(13 * dpr)}px "PingFang SC", "Avenir Next", sans-serif`
        ctx.fillText(m.title, x + 10 * dpr, y)
      }
    }

    let metres = 100
    while (metres * scale > w * 0.4 && metres >= 25) metres /= 2
    while (metres * scale < 48 * dpr) metres *= 2
    const bar = metres * scale
    const bx = 24 * dpr
    const by = h - 26 * dpr
    ctx.strokeStyle = '#e7eef6'
    ctx.lineWidth = 2 * dpr
    ctx.beginPath()
    ctx.moveTo(bx, by)
    ctx.lineTo(bx + bar, by)
    ctx.stroke()
    ctx.fillStyle = '#e7eef6'
    ctx.font = `${Math.round(12 * dpr)}px "PingFang SC", sans-serif`
    ctx.fillText(metres + ' 米', bx, by - 12 * dpr)
  }

  canvas.addEventListener('click', (ev) => {
    if (!onPick) return
    const rect = canvas.getBoundingClientRect()
    const x = ev.clientX - rect.left
    const y = ev.clientY - rect.top
    let best = null, bestD = 18
    for (const m of screenMarkers) {
      const d = Math.hypot(m.x - x, m.y - y)
      if (d < bestD) { best = m; bestD = d }
    }
    if (best && best.kind !== 'origin') onPick(best)
  })

  return { setGraphics, resize }
}
