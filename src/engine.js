/* engine.js — 口述线索解析（纯逻辑，无依赖，可在 Node 与浏览器共用）
 *
 * 从一段口述里读出：起点（任意自由地名）、出发方向、距离、左右转、巷口地标、要找的店的品类。
 * 否定 / 改口 / 「记不清」语义：后说的覆盖先说的；显式否定（不对、不是 X、记不清）会清空该字段。
 */

export const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 幺: 1, 二: 2, 两: 2, 俩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
export const CN_UNIT = { 十: 10, 百: 100, 千: 1000 }

/** 中文数字 / 阿拉伯数字 → 数值。返回 null 表示读不懂。 */
export function cnToNumber(s) {
  if (!s) return null
  s = String(s).trim()
  if (/^[0-9]+(\.[0-9]+)?$/.test(s)) return parseFloat(s)
  if (s === '半') return 0.5
  if (/^[零〇一幺二两俩三四五六七八九十百千半]+$/.test(s) === false) return null
  let total = 0, cur = 0, lastUnit = 0, hasHalf = false, seen = false
  for (const c of s) {
    if (c === '半') { hasHalf = true; seen = true; continue }
    if (c in CN_DIGIT) { cur = CN_DIGIT[c]; seen = true; continue }
    if (c in CN_UNIT) {
      const u = CN_UNIT[c]
      total += (cur || (u === 10 ? 1 : 0)) * u
      cur = 0
      lastUnit = u
      seen = true
    }
  }
  // 「两百五」「七百二」：末位省略单位
  if (cur && lastUnit >= 100 && !/[零〇]/.test(s.slice(-2, -1))) cur *= lastUnit / 10
  total += cur
  if (hasHalf) total += lastUnit ? lastUnit / 2 : 0.5
  return seen ? total : null
}

/** 「三四百」「三五十」这类约数取两端的中点。读不懂就返回 null。 */
function spanMidpoint(token) {
  const m = /^([一二三四五六七八九两])([一二三四五六七八九两])(百|十)$/.exec(token || '')
  if (!m) return null
  const a = CN_DIGIT[m[1]]
  const b = CN_DIGIT[m[2]]
  if (!(a > 0 && b > a)) return null
  return ((a + b) / 2) * (m[3] === '百' ? 100 : 10)
}

/* —— 方向词 —— */
export const DIRECTIONS = {
  东: [90, 0],    // 方位角（度，正北为 0，顺时针）；[dx, dy] 东向单位向量
  南: [180, 0],
  西: [270, 0],
  北: [0, 0],
  东南: [135, 0],
  东北: [45, 0],
  西南: [225, 0],
  西北: [315, 0]
}

/* —— 巷口地标：可搜的 POI 类别 —— */
export const LANDMARK_WORDS = [
  ['药店', /药店|药房|药铺|大药房/],
  ['花店', /花店|鲜花|卖花|花铺/],
  ['书店', /书店|书屋|书局|卖书/],
  ['文具店', /文具/],
  ['超市', /超市/],
  ['便利店', /便利店|小超市/],
  ['公交站', /公交站|公交车站|车站|站台|站牌|公交/],
  ['银行', /银行|信用社|ATM/],
  ['榕树', /榕树|大树|槐树|银杏/],
  ['面馆', /面馆|面店|拉面馆/]
]

/* —— 要找的店：品类 —— */
export const FOOD_WORDS = [
  ['馄饨', /云吞面|馄饨|云吞|抄手|扁食/],
  ['米粉', /螺蛳粉|米粉|米线|粉店|炒粉|汤粉|卖粉/],
  ['面馆', /炸酱面|牛肉面|拉面馆|面馆|面店|拉面|面条|吃面|卖面|小面/],
  ['包子', /小笼包|包子|馒头|小笼|生煎|早点/],
  ['小卖部', /小卖部|杂货|零食|小卖铺/],
  ['奶茶', /奶茶|茶饮|果茶/],
  ['咖啡', /咖啡馆|咖啡|coffee/],
  ['面馆', /拉面馆|面馆|面店/]
]

/* 跟大类同词的说法不单列精细原词；生煎、抄手、云吞面这类才交给下游优先搜。 */
const FOOD_GENERIC = new Set([
  '馄饨', '米粉', '米线', '粉店', '炒粉', '汤粉', '卖粉',
  '面馆', '面店', '拉面馆', '吃面', '卖面',
  '包子', '馒头', '早点',
  '小卖部', '杂货', '零食', '小卖铺',
  '奶茶', '茶饮', '果茶',
  '咖啡', '咖啡馆', 'coffee'
])

const REL_LANDMARK_BEFORE = /(?:药店|药房|药铺|大药房|花店|鲜花|花铺|书店|书屋|书局|文具店|超市|便利店|小超市|公交站|公交车站|银行|信用社|榕树|大树|槐树|银杏|面馆|面店|拉面馆)(?:的|那家|这家)?$/

const CTX_FOOD = /卖|吃|买|店里|要找|找的|想找|那家|好吃|味道|招牌|做的|开着的|排着队/
const CTX_LANDMARK = /巷口|路口|拐角|转角|口上|口子|旁边|边上|对面|隔壁|标志|门口|挨着|有棵|一棵|拐进|转进/

/** 显式否定检测：定位到某个片段是不是被否定了。 */
export function isNegated(text, start, end, clauseStart) {
  const pre = text.slice(Math.max(clauseStart, start - 5), start)
    .replace(/不对|不过|记不清|不记得|不太|不远|差不多|不知道|搞错|说错/g, '')
  if (/(不是|并非|并不|没有|没往|不往|不在|不朝|不向|别|不)$/.test(pre)) return true
  if (/不是.{0,2}$/.test(pre)) return true
  // 「不对」只否定同一句里的内容；句号后的「不对」是在改下一条线索
  const post = text.slice(end, end + 6).split(/[。！？!?\n]/)[0]
  return /^.{0,2}(不对|错了|说错|是错|搞错)/.test(post)
}

/** 按标点切句，保留每句在原文里的起始位置。 */
export function splitClauses(text) {
  const out = []
  const re = /(?:[^，。,.!！?？；;、\n]|(?<=[0-9])\.(?=[0-9]))+/g
  let m
  while ((m = re.exec(text))) out.push({ s: m[0], start: m.index })
  return out
}

/* —— 起点：自由地名 —— */
const PLACE_SUFFIX = /(馆|院|楼|堂|阁|寺|庙|塔|桥|站|港|机场|车站|广场|公园|中心|门|门楼|商场|市场|酒店|宾馆|大学|学院|中学|小学|幼儿园|医院|书店|图书馆|体育馆|剧院|影城|小区|村|镇|街|路|巷|弄|里|城|区|大厦|中心|俱乐部|会所|展馆|博物馆|客运|地铁站)/
const STOPWORDS = new Set(['我', '你', '他', '她', '们', '从', '出发', '出来', '门口', '旁边', '边上', '这', '那', '有', '是', '在', '往', '向', '朝', '走', '去', '到', '了', '的', '和', '跟', '与', '就', '还', '再', '然后', '所以', '应该', '大概', '好像', '记得', '记得是', '好像有', '是不是', '就是', '一个', '什么'])

/**
 * 从一段话里抠出一个自由地名当起点。
 * 优先：显式触发词（从…出来 / 在…旁边 / 从…出发）包裹的短串；
 * 其次：结尾带地名后缀的词组；再次：唯一的专名候选。
 */
export function extractPlaceName(clause) {
  const s = String(clause || '').trim()
  if (!s) return null
  // 没有「从 / 在 / 旁边」这类起点触发词时，不把巷、店、方向句当成地名。
  if (!/(从|在|由|离开|出了|旁边|边上)/.test(s)) return null

  const patterns = [
    /(?:从|在|由|离开|出了)\s*([^，,。；;！!？?\s]{1,14}?)\s*(?:出来|出发|门口|旁边|边上|这儿|这里|那儿|那里|楼下|楼下出来|走出|走出后)/,
    /(?:从|在|由)\s*([^，,。；;！!？?\s]{1,12}?)\s*(?:出来|出发)/,
    /(?:从|在|由)\s*([^，,。；;！!？?\s]{1,12})\s*(?:往|向|朝)/
  ]
  for (const re of patterns) {
    const m = re.exec(s)
    if (m) {
      const cand = cleanPlace(m[1])
      if (cand) return cand
    }
  }

  // 触发词句里，结尾带地名后缀的最长词组。
  if (!/(拐|小巷|记不清|不记得)/.test(s)) {
    const suffixed = /([\u4e00-\u9fa5A-Za-z0-9·]{2,12}?(?:馆|院|楼|堂|阁|寺|庙|塔|桥|站|广场|公园|中心|商场|市场|酒店|宾馆|大学|学院|中学|小学|幼儿园|医院|图书馆|体育馆|剧院|小区|村|镇|街|路|巷|弄|里))/g
    let best = null, sm
    while ((sm = suffixed.exec(s))) {
      const cand = cleanPlace(sm[1])
      if (cand && (!best || cand.length > best.length)) best = cand
    }
    if (best) return best
  }
  return null
}

function cleanPlace(raw) {
  if (!raw) return null
  let s = String(raw).trim()
  s = s.replace(/^[的与和跟从在到往向朝]+/, '').replace(/[的了呀啊呢吗吧着过]+$/, '')
  s = s.replace(/(出来|出发|门口|旁边|边上|那边|这边|这儿|这里|那儿|那里|楼下|走出|走出后|走的|附近)/g, '')
  // 「人民广场东门」：只取地名去检索。门向说的是从哪个门出来，不是往哪走。
  s = s.replace(/(东南|东北|西南|西北|东|南|西|北)门$/, '')
  s = s.trim()
  if (!s || s.length < 2 || s.length > 14) return null
  if (STOPWORDS.has(s)) return null
  if (/^[0-9.元块毛斤]+$/.test(s)) return null
  if (/^(东西南北东南西北上下左右前后里外)+$/.test(s)) return null
  if (/[0-9]/.test(s) && /[米公里千米]/.test(s)) return null
  if (/^(不对|不是|方向|距离|多少米|多远|左右|巷口|路口|那家|这家)/.test(s)) return null
  // 纯方向词不是地名；地名内部可以有「东」（东方路）。
  if (/^(东|南|西|北|东南|东北|西南|西北|东门|南门|西门|北门)$/.test(s)) return null
  // 纯距离词（半公里 / 五百米）不是地名
  if (/^(半|[0-9.]+|[零〇一幺二两俩三四五六七八九十百千半]+)\s*(公里|千米|米|km|里地)$/i.test(s)) return null
  if (/(记不清|不记得|想不起|不确定|说不准|对了|改口|重来)/.test(s)) return null
  if (/(拐|前面|后面|里面|外面|走边|右边|左边|小巷)/.test(s)) return null
  // 「走马楼」「买卖街」是地名；「走出去」「吃饭那里」不是
  if (/(走|转|吃|喝|买|卖)/.test(s) && (!PLACE_SUFFIX.test(s.slice(-2)) || /(走|转)(进|到|出|过|去|了)|[吃喝买卖](饭|酒|东西|的)/.test(s))) return null
  // 「方砖厂胡同」「黑芝麻胡同小学」是地名；「那条胡同」「小胡同」不是
  if (/^(这|那|一|某|哪|有|小|老|窄|条|个|里)*胡同/.test(s)) return null
  if (/(药店|药房|馄饨|便利店|超市|银行|书店|咖啡|面馆|公交)/.test(s)) return null
  return s
}

/* —— 主入口 —— */

/**
 * 读一段口述里的线索。
 * @param {string} text
 * @returns {{
 *   origin: string|null, originKnown: boolean,
 *   direction: string|null, directionKnown: boolean,
 *   meters: number|null, metersKnown: boolean,
 *   turn: '左'|'右'|null, turnKnown: boolean,
 *   landmark: string|null, landmarkKnown: boolean,
 *   food: string|null, foodKnown: boolean,
 *   foodTerm: string|null, relation: '对面'|'旁边'|null, unlisted: boolean,
 *   city: string|null, lane: boolean, events: Array
 * }}
 */
export function readClues(text) {
  const res = {
    origin: null, originKnown: false,
    direction: null, directionKnown: false,
    meters: null, metersKnown: false,
    turn: null, turnKnown: false,
    landmark: null, landmarkKnown: false,
    food: null, foodKnown: false,
    foodTerm: null,
    relation: null,
    unlisted: false,
    city: null,
    lane: false,
    events: []
  }
  if (!text) return res
  text = String(text).replace(/\s+/g, ' ')
  const events = []
  const clauses = splitClauses(text)

  clauses.forEach(cl => {
    const s = cl.s, base = cl.start
    let m, re
    const push = (field, value, idx, len, noNeg) => {
      const abs = base + idx
      if (!noNeg && isNegated(text, abs, abs + len, base)) return
      events.push({ pos: abs, field, value, len: len || 0 })
    }

    // 巷子
    re = /巷|胡同|弄堂|小路|小道|岔路|路口|街口|拐进|转进/g
    while ((m = re.exec(s))) push('lane', true, m.index, m[0].length, true)

    // 起点：自由地名
    const beforeOrigin = events.filter(e => e.field === 'origin').length
    re = /(?:从|在|由|离开|出了)\s*([^，,。；;！!？?\s]{1,14}?)\s*(?:出来|出发|门口|旁边|边上|这儿|这里|那儿|那里|楼下|走出)/g
    while ((m = re.exec(s))) {
      const name = cleanPlace(m[1])
      if (!name) continue
      // 名字在触发词之后的位置
      const nameOffset = m[0].indexOf(m[1])
      push('origin', name, m.index + nameOffset, name.length)
    }
    if (events.filter(e => e.field === 'origin').length === beforeOrigin) {
      const name = extractPlaceName(s)
      if (name) {
        const idx = s.indexOf(name)
        push('origin', name, Math.max(0, idx), name.length)
      }
    }

    // 起点记不清 / 不是那儿
    re = /(?:从哪|哪儿|哪里|什么地方|起点|出发点).{0,4}(忘|不记得|记不清|想不起|不确定)|(?:忘|不记得|记不清|想不起|不确定).{0,4}(?:从哪|哪儿|哪里|起点|出发点)/g
    while ((m = re.exec(s))) push('origin', null, m.index + m[0].length, 0, true)

    // 方向：东南西北 / 往东走
    re = /(东南|东北|西南|西北|东|南|西|北)/g
    while ((m = re.exec(s))) {
      const dir = m[1]
      // 「东门」这类门名不算方向；「东西南北」连写时只取单字已够用
      const after = s.slice(m.index + m[1].length, m.index + m[1].length + 3)
      const before = s.slice(Math.max(0, m.index - 3), m.index)
      if (/^方[向向]/.test(after)) continue
      // 「东门出来」说的是从哪个门出来，不是往东走；「往东门走」才是方向
      if (/^门/.test(after) && !/[往向朝]$/.test(before)) continue
      if (/^(东西南北)(东西南北)/.test(s.slice(m.index))) continue
      if (/^面|^侧/.test(after) && !/走|拐|方向/.test(s.slice(m.index + m[1].length))) {
        // 「东面」——仍算方向
      }
      // 明确的方向词才推事件；孤立的「北」在「南北方向」这类词里跳过
      if (/^东西南北向$/.test(s.slice(m.index - 1, m.index + 4))) continue
      push('direction', dir, m.index, m[1].length)
    }
    // 同一句里提到拐 / 左 / 右，忘的是转向；否则忘的是出门往哪走。两者不互相清空。
    re = /(?:方向|往哪|哪边|朝哪|左还是右|左转右转|左右).{0,4}(忘|不记得|记不清|想不起|不确定|说不准)|(?:忘|不记得|记不清|想不起).{0,4}(?:方向|往哪|哪边|朝哪|左还是右|左转还是右转|左右)/g
    while ((m = re.exec(s))) push(/拐|转|左|右/.test(s) ? 'turn' : 'direction', null, m.index + m[0].length, 0, true)

    // 距离：五百米 / 半公里 / 0.5公里 / 两百多米 / 一公里半
    re = /([0-9.]+|[零〇一幺二两俩三四五六七八九十百千半]+)\s*(多|来|左右|上下|几)?\s*(公里|千米|km|米|m|里地)(半)?/gi
    while ((m = re.exec(s))) {
      const n = spanMidpoint(m[1]) ?? cnToNumber(m[1])
      if (n == null || isNaN(n)) continue
      const unit = String(m[3]).toLowerCase()
      let meters
      if (unit === '公里' || unit === '千米' || unit === 'km') meters = n * 1000
      else if (unit === '里地') meters = n * 500
      else meters = n
      if (m[4]) meters += (unit === '米' || unit === 'm') ? 0 : 500
      if (meters > 0 && meters < 5000) push('meters', Math.round(meters), m.index, m[0].length)
    }
    re = /(多远|多少米|距离|走了多久|走了多远).{0,4}(忘|不记得|记不清|想不起)|(?:忘|不记得|记不清|想不起).{0,4}(多远|多少米|距离)/g
    while ((m = re.exec(s))) push('meters', null, m.index + m[0].length, 0, true)

    // 左右转
    re = /(往|向|朝)?(左|右)(转|拐|手|边|侧|弯|面)?/g
    while ((m = re.exec(s))) {
      const i = m.index + (m[1] ? m[1].length : 0)
      const prev = s[i - 1] || ''
      const next = s[i + 1] || ''
      if ((m[2] === '左' && next === '右') || (m[2] === '右' && prev === '左')) continue // 「左右」是约数
      if (!m[1] && !m[3] && !/^\s*(左|右)\s*[啊吧呀的吗嘛]?\s*$/.test(s)) continue
      push('turn', m[2], m.index, m[0].length)
    }

    // 地标与品类
    const foodCtx = CTX_FOOD.test(s)
    const landCtx = CTX_LANDMARK.test(s)
    for (const [name, rx] of LANDMARK_WORDS) {
      const g = new RegExp(rx.source, 'g')
      while ((m = g.exec(s))) {
        if (name === '面馆' && !(landCtx && !foodCtx)) continue
        // 「对面」里的「面」不是面馆
        if (m[0].startsWith('面') && s[m.index - 1] === '对') continue
        push('landmark', name, m.index, m[0].length)
      }
    }
    for (const [name, rx] of FOOD_WORDS) {
      const g = new RegExp(rx.source, 'g')
      while ((m = g.exec(s))) {
        if (name === '面馆' && landCtx && !foodCtx) continue
        if (m[0].startsWith('面') && s[m.index - 1] === '对') continue
        const abs = base + m.index
        if (isNegated(text, abs, abs + m[0].length, base)) continue
        const term = FOOD_GENERIC.has(m[0]) ? null : m[0]
        events.push({ pos: abs, field: 'food', value: name, len: m[0].length, term })
      }
    }
    // 店相对已说出的地标：在药店对面 / 药房旁边。起点句的「在人民广场旁边」不算。
    re = /对面|旁边|边上|隔壁/g
    while ((m = re.exec(s))) {
      const before = s.slice(Math.max(0, m.index - 12), m.index)
      const landmarkBefore = REL_LANDMARK_BEFORE.test(before)
      const correction = /(?:不是|并非|改成|改为|应该是|就是)$/.test(before) || /^(?:是|就是|应该是)$/.test(before)
      if (!landmarkBefore && !correction) continue
      const mapped = m[0] === '对面' ? '对面' : '旁边'
      const abs = base + m.index
      if (isNegated(text, abs, abs + m[0].length, base)) {
        events.push({ pos: abs, field: 'relation', value: null, len: 0 })
      } else {
        events.push({ pos: abs, field: 'relation', value: mapped, len: m[0].length })
      }
    }
    re = /没招牌|没有招牌|无招牌|没挂招牌|(?:没(?:有)?|未)(?:被)?(?:高德(?:地图)?|地图)(?:收录|登记|标注)|(?:不|没)在(?:高德)?地图上|(?:地图|高德)(?:里|上)?查不到|地图上搜不到|地图上找不到|地图上没有|搜不到|没搜到|搜不着|未收录|没收录|没被收录|没有收录/g
    while ((m = re.exec(s))) {
      const abs = base + m.index
      const listed = isNegated(text, abs, abs + m[0].length, base)
      events.push({ pos: abs, field: 'unlisted', value: !listed, len: m[0].length })
    }
    // 忘了店名很正常，不等于忘了卖什么
    re = /(卖什么|卖啥|什么店).{0,4}(忘|不记得|记不清|想不起)|(?:忘|不记得|记不清|想不起).{0,4}(卖什么|卖啥|什么店)/g
    while ((m = re.exec(s))) push('food', null, m.index + m[0].length, 0, true)
    re = /(巷口|路口|标志|旁边|地标).{0,6}(忘|不记得|记不清|想不起)|(?:忘|不记得|记不清|想不起).{0,4}(巷口|路口|标志|旁边|地标)/g
    while ((m = re.exec(s))) push('landmark', null, m.index + m[0].length, 0, true)

    // 城市
    const cityRx = /(上海|北京|广州|深圳|杭州|南京|苏州|成都|重庆|武汉|西安|天津|青岛|长沙|郑州|合肥|福州|厦门|济南|宁波|无锡|大连|沈阳|昆明|贵阳|南宁|海口|兰州|银川|西宁|乌鲁木齐|呼和浩特|哈尔滨|长春|石家庄|太原|拉萨|南昌|珠海|佛山|东莞|中山|惠州|汕头|常州|徐州|南通|扬州|绍兴|温州|台州|泉州|汕头|珠海|洛阳|襄阳|桂林|遵义|绵阳|宜宾|芜湖|蚌埠|保定|廊坊|烟台|潍坊|淄博|临沂|济宁|扬州|扬州)/g
    while ((m = cityRx.exec(s))) push('city', m[1], m.index, m[1].length)
    // 名单外的城市：「在嘉兴市」「嘉兴市的」
    // 只认句首或紧跟「在/从/去/到」的「××市」，且「市」后不是 场/中心/区 等，避免把「海鲜市场」「市中心」当城市
    re = /(?:[在从去到]|^)([\u4e00-\u9fa5]{2,4}?)市(?![场中区民政面内里口级集])/g
    while ((m = re.exec(s))) { if (!/^(上海|北京|广州|深圳|杭州|南京|苏州|成都|重庆|武汉|西安|天津)$/.test(m[1]) && !/[超菜夜集城站边是的去到在从门路场]/.test(m[1])) push('city', m[1], m.index + m[0].indexOf(m[1]), m[1].length) }
  })

  const covers = events.filter(e => (e.field === 'origin' || e.field === 'city') && e.value && e.len)
  const visible = events.filter(e => {
    if (e.field !== 'direction' || e.value == null) return true
    const a = e.pos, b = e.pos + (e.len || 1)
    return !covers.some(c => a < c.pos + c.len && b > c.pos)
  })
  visible.sort((a, b) => a.pos - b.pos)
  let lastFoodEnd = 0
  for (const e of visible) {
    if (e.field === 'lane') { res.lane = res.lane || e.value; continue }
    if (e.field === 'city') { res.city = e.value; continue } // 后说的城市覆盖先说的
    if (e.field === 'relation') { res.relation = e.value; continue }
    if (e.field === 'unlisted') { res.unlisted = e.value === true; continue }
    if (e.field === 'food') {
      // “吃炸酱面的那家面馆”后半句只是在说明店的类型。显式改口仍覆盖。
      const keepSpecific = res.food === e.value && !e.term && res.foodTerm &&
        !/(?:不对|改成|记错|其实|不是)/.test(text.slice(lastFoodEnd, e.pos)) ? res.foodTerm : null
      lastFoodEnd = e.pos + e.len
      res.food = e.value
      res.foodKnown = true
      res.foodTerm = e.value == null ? null : (e.term || keepSpecific || null)
      continue
    }
    if (e.field === "meters") res.moreMeters = e.value != null && /多/.test(text.slice(e.pos, e.pos + e.len + 1))
    res[e.field] = e.value // 后说覆盖前说；null 表示明确清空
    res[e.field + 'Known'] = true
  }
  res.events = visible
  return res
}

/** 距离容差：max(60, 15%) */
export function meterTolerance(m) {
  if (m == null || isNaN(m)) return 0
  return Math.max(60, m * 0.15)
}

/** 方位词 → 正北为 0、顺时针的角度。 */
export function directionBearing(name) {
  const v = DIRECTIONS[name]
  return v ? v[0] : null
}

/** 该字段是否已知（用于「一次只问一个」的提问顺序） */
export function isKnown(clues, field) {
  if (!clues) return false
  switch (field) {
    case 'meters': return clues.meters != null
    case 'origin': return !!clues.origin
    case 'direction': return !!clues.direction
    case 'turn': return !!clues.turn
    case 'landmark': return !!clues.landmark
    case 'food': return !!clues.food
    default: return false
  }
}
