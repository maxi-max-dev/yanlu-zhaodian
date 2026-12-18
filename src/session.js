/** 口述、撤回、排除、点选地点。纯数据，页面和测试共用。 */

export function derive(actions, draft = '') {
  const says = []
  const skips = {}
  const excluded = []
  let chosen = null
  for (const a of actions || []) {
    if (a.t === 'say') {
      const text = String(a.text || '').trim()
      if (text) says.push(text)
      if (a.skip) skips[a.skip] = true
    } else if (a.t === 'exclude' && a.id) {
      excluded.push(a.id)
    } else if (a.t === 'choose' && a.place) {
      chosen = a.place
    }
  }
  const extra = String(draft || '').trim()
  if (extra) says.push(extra)
  return { text: says.join('。'), skips, excluded, chosen }
}

export function clueSignature(clues, chosen) {
  const c = clues || {}
  return JSON.stringify({
    origin: c.origin || null,
    city: c.city || null,
    direction: c.direction || null,
    meters: c.meters == null ? null : c.meters,
    turn: c.turn || null,
    landmark: c.landmark || null,
    food: c.food || null,
    chosen: chosen && chosen.id || null
  })
}

/** 线索没变就只重画（排除、点选卡片），变了才允许再调高德。 */
export function planUpdate(prevSig, nextSig, hasScene) {
  if (hasScene && prevSig === nextSig) return 'paint'
  return 'fetch'
}
