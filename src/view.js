import { project, arcPoints, METRES_PER_DEGREE } from './geo.js'

/** 回放地图：只画线索几何，不画虚构街道底图。 */
export function mountReplay(canvas, onPick, onPoint) {
  const ctx = canvas.getContext('2d')
  const ownerDoc = () => canvas.ownerDocument || globalThis.document || null
  const ownerWin = () => {
    const doc = ownerDoc()
    return (doc && doc.defaultView) || globalThis.window || null
  }
  let graphics = null
  let screenMarkers = []
  let lastFrame = null
  let pickMode = false

  function resize() {
    const rect = canvas.getBoundingClientRect()
    const dpr = Math.min((ownerWin() && ownerWin().devicePixelRatio) || 1, 2)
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
    if (g.focus && g.focus.length >= 2) return g.focus.filter(Boolean)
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
      lastFrame = null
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
    const doc = ownerDoc()
    const ticket = doc && doc.querySelector ? doc.querySelector('.ticket') : null
    const edge = Math.min(h, (ticket?.getBoundingClientRect().top ?? h / dpr) * dpr)
    const top = Math.min(105 * dpr, edge * 0.44), bottom = Math.max(top + 1, edge - 50 * dpr)
    const span = g.focus?.length ? 40 : 80
    const scale = Math.max(0.001, Math.min((w - 96 * dpr) / Math.max(span, maxX - minX),
      (bottom - top) / Math.max(span, maxY - minY)))
    const sx = (w - (minX + maxX) * scale) / 2
    const sy = (top + bottom + (minY + maxY) * scale) / 2
    lastFrame = { origin: anchor, scale, sx, sy, dpr }
    const toXY = (lnglat) => {
      const [x, y] = project(anchor, lnglat)
      return [sx + x * scale, sy - y * scale]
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

    if (g.focus?.length === 2 && g.markers.some(m => m.kind === 'guess')) {
      ctx.beginPath()
      trace(g.focus)
      ctx.setLineDash([4 * dpr, 6 * dpr])
      ctx.strokeStyle = '#9eb7c1'
      ctx.lineWidth = 1.5 * dpr
      ctx.stroke()
      ctx.setLineDash([])
    }
    const kindColor = { origin: '#f4f7fb', mouth: '#d7c4a3', poi: '#ff6b4a', anchor: '#d7c4a3', guess: '#c23b32' }
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    const placed = []
    for (const m of g.markers || []) {
      if (!m.location) continue
      const [x, y] = toXY(m.location)
      screenMarkers.push({ id: m.id, kind: m.kind, title: m.title, x: x / dpr, y: y / dpr })
      ctx.beginPath()
      if (m.kind === 'guess') {
        ctx.strokeStyle = '#ff8c66'
        ctx.lineWidth = 2 * dpr
        ctx.setLineDash([4 * dpr, 3 * dpr])
        ctx.arc(x, y, 8 * dpr, 0, Math.PI * 2)
        ctx.stroke()
        ctx.setLineDash([])
      } else if (m.kind === 'anchor') {
        ctx.fillStyle = '#d7c4a3'
        ctx.fillRect(x - 6 * dpr, y - 6 * dpr, 12 * dpr, 12 * dpr)
      } else {
        ctx.fillStyle = kindColor[m.kind] || '#fff'
        ctx.arc(x, y, (m.kind === 'poi' ? 7 : 5) * dpr, 0, Math.PI * 2)
        ctx.fill()
      }
      if (m.title) {
        ctx.fillStyle = '#e7eef6'
        ctx.font = `${Math.round(13 * dpr)}px "PingFang SC", "Avenir Next", sans-serif`
        const title = m.kind === 'guess' ? '推测位置' : m.title.replace(/^模拟 · /, '')
        const textW = ctx.measureText(title).width
        let tx = x + 12 * dpr
        if (tx + textW > w - 8 * dpr) tx = Math.max(8 * dpr, x - 12 * dpr - textW)
        let ty = m.kind === 'guess' ? y + 20 * dpr : m.kind === 'anchor' ? y - 18 * dpr : y
        for (const prev of placed) {
          if (Math.abs(prev.x - tx) < textW && Math.abs(prev.y - ty) < 16 * dpr) ty += 18 * dpr
        }
        if (ty > h - 8 * dpr) ty = Math.max(16 * dpr, y - 18 * dpr)
        placed.push({ x: tx, y: ty })
        ctx.fillText(title, tx, ty)
      }
    }

    let metres = 100
    while (metres * scale > w * 0.4 && metres >= 25) metres /= 2
    while (metres * scale < 48 * dpr) metres *= 2
    const bar = metres * scale
    const bx = 24 * dpr
    const by = edge - 12 * dpr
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

  function unproject(cssX, cssY) {
    const f = lastFrame
    if (!f || !f.scale) return null
    const x = cssX * f.dpr
    const y = cssY * f.dpr
    const east = (x - f.sx) / f.scale
    const north = (f.sy - y) / f.scale
    const lat = f.origin[1] + north / METRES_PER_DEGREE
    const cos = Math.cos(f.origin[1] * Math.PI / 180)
    const lng = f.origin[0] + east / (METRES_PER_DEGREE * (cos || 1))
    return [lng, lat]
  }

  canvas.addEventListener('click', (ev) => {
    const rect = canvas.getBoundingClientRect()
    const x = ev.clientX - rect.left
    const y = ev.clientY - rect.top
    if (pickMode && onPoint) {
      const lnglat = unproject(x, y)
      if (lnglat) onPoint(lnglat)
      return
    }
    if (!onPick) return
    let best = null, bestD = 18
    for (const m of screenMarkers) {
      const d = Math.hypot(m.x - x, m.y - y)
      if (d < bestD) { best = m; bestD = d }
    }
    if (best && best.kind !== 'origin' && best.kind !== 'anchor' && best.kind !== 'guess') onPick(best)
  })

  const doc = ownerDoc()
  const viewWin = ownerWin()
  const ticket = doc && doc.querySelector ? doc.querySelector('.ticket') : null
  if (ticket && viewWin && viewWin.ResizeObserver) new viewWin.ResizeObserver(draw).observe(ticket)
  return {
    setGraphics,
    resize,
    setPickMode(v) { pickMode = !!v }
  }
}
