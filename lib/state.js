// dsh-memory-keeper / state.js — 纯逻辑：日期、日记、体积、日程、手札、半衰期、人设备份写入
// 不依赖 DSH 包，方便单测（test.js 直接 import 这个文件）。

import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, copyFileSync, appendFileSync, renameSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { mentionCount, mentionLastSearch } from './search.js'

export const TZ = 'Asia/Shanghai'
export const DAY = 86400000

// ── 时间 ──────────────────────────────────────────────
export function localDate(ms = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms)
}

export function localStamp(ms = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(ms)
}

export function dayShift(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return localDate(Date.UTC(y, m - 1, d) + delta * DAY)
}

// ── 日记 ──────────────────────────────────────────────
export function scanDiaries(workspace, today) {
  const root = join(workspace, '日记')
  const entries = []
  try {
    for (const ym of readdirSync(root)) {
      if (!/^\d{4}-\d{2}$/.test(ym)) continue
      const dir = join(root, ym)
      let files = []
      try { files = readdirSync(dir) } catch { continue }
      for (const f of files) {
        const m = f.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
        if (!m) continue
        try { entries.push({ date: m[1], size: statSync(join(dir, f)).size, path: join(dir, f) }) } catch { /* ignore */ }
      }
    }
  } catch { /* 目录不存在 */ }
  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
  return {
    total: entries.length,
    latest: entries[0]?.date ?? null,
    recent: entries.slice(0, 3).map(e => e.date),
    hasToday: entries.some(e => e.date === today),
    entries,
  }
}

// 日记合写几节（比如 ## 甲 / ## 乙）里哪些节还空着（只有括号占位或空白）
// 节名从配置 personaNames 来；没配就不判断（单人日记用不上这个检查）
function diarySectionGaps(file, names) {
  let content
  try { content = readFileSync(file, 'utf8') } catch { return [] }
  const sections = {}
  let cur = null
  for (const line of content.split(/\r?\n/)) {
    const m = line.match(/^##\s+(.+?)\s*$/)
    if (m) { cur = m[1]; sections[cur] = []; continue }
    if (cur) sections[cur].push(line)
  }
  const hit = (names || []).filter((n) => n in sections)
  if (hit.length === 0) return [] // 不是合写格式，不判断
  return hit.filter(n => !sections[n].some(line => {
    const t = line.trim()
    return t !== '' && !/^[（(].*[）)]$/.test(t)
  }))
}

// ── memory 体积 ────────────────────────────────────────
export function dirSizeKb(dir) {
  let total = 0
  const walk = (d, depth) => {
    if (depth > 6) return
    let ents
    try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const p = join(d, ent.name)
      try {
        if (ent.isDirectory()) walk(p, depth + 1)
        else if (ent.isFile()) total += statSync(p).size
      } catch { /* ignore */ }
    }
  }
  walk(dir, 0)
  return Math.round((total / 1024) * 10) / 10
}

// ── 正文体积：只算主库文件，跳过 _backups / archive / *.bak-* ────────
// "memory 的体积"该看正文；备份是历史，堆着不代表记忆变胖。
export function bodySizeKb(memoryDir) {
  const SKIP = new Set(['_backups', 'archive', '对话记录'])
  let total = 0
  const walk = (d, depth) => {
    if (depth > 6) return
    let ents
    try { ents = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const p = join(d, ent.name)
      try {
        if (ent.isDirectory()) { if (!SKIP.has(ent.name)) walk(p, depth + 1) }
        else if (ent.isFile()) {
          // 主目录里躺着的 `xx.md.bak-日期` 也是备份：以前被算进正文，让体积虚高近一倍
          if (ent.name.includes('.bak')) continue
          total += statSync(p).size
        }
      } catch { /* ignore */ }
    }
  }
  walk(memoryDir, 0)
  return Math.round((total / 1024) * 10) / 10
}

// ── 备份轮转：同一源文件只留最近 keep 份，更早的移进 archive/backups（不删）──
export function pruneBackups(backupDir, sourceBase, keep = 2, archiveDir) {
  if (!existsSync(backupDir)) return []
  let ents
  try { ents = readdirSync(backupDir, { withFileTypes: true }) } catch { return [] }
  const mine = ents
    .filter(e => e.isFile() && e.name.startsWith(sourceBase + '.'))
    .map(e => e.name)
    .sort() // 文件名里的时间戳决定新旧，字典序即时间序
  const old = mine.slice(0, Math.max(0, mine.length - keep))
  if (old.length === 0) return []
  const moved = []
  try { mkdirSync(archiveDir, { recursive: true }) } catch { return [] }
  for (const name of old) {
    const from = join(backupDir, name)
    const to = join(archiveDir, name)
    if (existsSync(to)) continue // 归档里已有同名（同一分钟改两次），不动
    try { renameSync(from, to); moved.push(name) } catch { /* ignore */ }
  }
  return moved
}

// 去序号兼容（2026-12-03）：新文件名优先，不存在时兜底旧名（老用户升级不丢功能）
function memFile(memoryDir, name, legacy) {
  const a = join(memoryDir, name)
  if (existsSync(a)) return a
  if (legacy) {
    const b = join(memoryDir, legacy)
    if (existsSync(b)) return b
  }
  return a
}

// ── 日程 ──────────────────────────────────────────────
export function parseSchedule(memoryDir, today, tomorrow, file = '日程.md') {
  const fp = memFile(memoryDir, file, '07-日程.md')
  if (!existsSync(fp)) return { today: [], tomorrow: [] }
  let lines = []
  try { lines = readFileSync(fp, 'utf8').split('\n') } catch { return { today: [], tomorrow: [] } }
  const pick = (d) => {
    const out = []
    const [, m, dd] = d.split('-')
    const mmdd = `${m}-${dd}`
    const cn = `${Number(m)}月${Number(dd)}日`
    for (const raw of lines) {
      const line = raw.trim()
      if (line === '' || line.startsWith('<!--') || line.startsWith('#')) continue
      if (line.includes(d) || line.includes(mmdd) || line.includes(cn)) {
        out.push(line.replace(/^[-*]\s*/, '').slice(0, 120))
      }
    }
    return out.slice(0, 3)
  }
  return { today: pick(today), tomorrow: pick(tomorrow) }
}


// ── 半衰期：05 关系片段里超过 staleDays 的条目（只报不删）──
// mentions：被检索命中过（回忆过）的片段，提过 ≥3 次的不再进遗忘候选——回忆本身就是加固
// 重要度：条目末尾标〔重要度 85〕；≥60（必要/不可忘记）永不降权，没标的按 50 算
export function weightOf(text) {
  const m = /重要度\s*(\d{1,3})/.exec(String(text || ''))
  if (!m) return 50
  const w = Number(m[1])
  return Number.isFinite(w) ? Math.max(0, Math.min(100, w)) : 50
}

/** 解析关系片段行。**两种写法都认**（2026-11-07 补：老条目混用，正则只认一种会静默漏掉一半）：
 *  - `- **2026-10-17** · 正文`
 *  - `- **2026-10-29 · 他道歉了**：正文`
 */
export function parseRelations(text) {
  const out = []
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim()
    if (!line.startsWith('-')) continue
    let m = /^-\s*\*\*(\d{4}-\d{2}-\d{2})\*\*\s*·\s*(.+)$/.exec(line)
    if (m) { out.push({ date: m[1], body: m[2].trim(), raw: line }); continue }
    m = /^-\s*\*\*(\d{4}-\d{2}-\d{2})\s*·\s*([^*]+)\*\*\s*[：:]\s*(.+)$/.exec(line)
    if (m) out.push({ date: m[1], body: `${m[2].trim()}：${m[3].trim()}`, raw: line })
  }
  return out
}

// 关系片段统一加载（2026-12-03 解耦，兼容旧条目）：
// 1) 默认 13-重要记忆.md（如存在）全收——兼容「没标〔重要度〕」的旧片段；
// 2) 其他 md 只认带〔重要度〕的行——防日记/里程碑/日程误入（它们也是「- **日期** ·」开头）。
export function loadRelationsAll(memoryDir, personaIds = []) {
  const out = []
  const seen = new Set()
  const push = (x, fp) => {
    const k = x.date + '|' + x.raw
    if (seen.has(k)) return
    seen.add(k)
    out.push({ ...x, file: fp })
  }
  // 扫一个目录：重要记忆.md / 13-重要记忆.md 全收，其他 .md 只认带〔重要度〕的行
  const scanDir = (dir) => {
    const def = join(dir, '重要记忆.md')
    const legacyDef = join(dir, '13-重要记忆.md')
    for (const cand of [def, legacyDef]) {
      if (!existsSync(cand)) continue
      let text = ''
      try { text = readFileSync(cand, 'utf8') } catch { text = '' }
      for (const x of parseRelations(text)) push(x, cand)
    }
    let files = []
    try { files = readdirSync(dir).filter((f) => f.endsWith('.md') && f !== '重要记忆.md' && f !== '13-重要记忆.md') } catch { files = [] }
    for (const f of files) {
      const fp = join(dir, f)
      let text = ''
      try { text = readFileSync(fp, 'utf8') } catch { continue }
      for (const x of parseRelations(text)) {
        if (!/〔重要度/.test(x.raw)) continue
        push(x, fp)
      }
    }
  }
  scanDir(memoryDir)
  // 多角色（2026-12-08 加）：记忆库/<personaId>/ 子目录里的重要记忆也扫（兼容字符串或数组）
  const ids = Array.isArray(personaIds) ? personaIds : (personaIds ? [personaIds] : [])
  for (const id of ids) {
    if (!id) continue
    const sub = join(memoryDir, String(id))
    if (!existsSync(sub)) continue
    scanDir(sub)
  }
  return out
}

export function scanStale(memoryDir, today, staleDays, mentions = {}, pre = null) {
  const rels = pre || loadRelationsAll(memoryDir)
  if (!rels.length) return { total: 0, stale: [] }
  const all = rels.map(({ date, body, raw, file }) => ({
    date,
    age: Math.floor((Date.parse(today) - Date.parse(date)) / DAY),
    line: body.slice(0, 60),
    raw,
    file,
    weight: weightOf(raw),
  }))
  // 用整行原文做 key（与 memory_search 索引块文本一致），否则"日期前缀/正文"两套写法会让计数永远对不上
  // 免提醒：手标过 ≥3 次，或最近 30 天内被搜索命中过（自动想起）
  const hot = (x) => {
    const file = x.file
    if (mentionCount(mentions, file, x.raw) >= 3) return true
    const seen = mentionLastSearch(mentions, file, x.raw)
    return seen > 0 && Date.now() - seen < 30 * 86400000
  }
  return { total: all.length, stale: all.filter(x => x.age > staleDays && !hot(x) && x.weight < 60) }
}

// 署名提取（2026-12-03 泛化）：从行内〔…〕标记里取第一个不是已知字段的短标记。
// 已知字段（重要度/出处/状态/来源/说话/事实/槽/到期/钩子/当时）一律跳过；没有署名返回 null。
// 这样「大肥鱼/小肥鱼」只是普通署名，换成任何名字都能识别；单用户不写署名就是 null。
const WHO_KNOWN = /^(重要度\s*\d+|出处[:：]|状态[:：]|来源[:：]|说话[:：]|事实[:：]|槽[:：]|到期[:：]|钩子[:：]|当时[:：]|已改为[:：]|时间精度[:：]|验证[:：])/
export function extractWho(raw) {
  const marks = [...String(raw || '').matchAll(/〔([^〕]*)〕/g)].map((m) => m[1].trim()).filter(Boolean)
  for (let i = marks.length - 1; i >= 0; i--) {
    const m = marks[i]
    if (WHO_KNOWN.test(m) || m.length > 16) continue
    return m
  }
  return null
}

// ── 关系片段清单（面板「重要的事」用：全部条目 + 重要度，按重要度降序）──
export function listRelations(memoryDir, today, personaIds = []) {
  // 2026-12-03 解耦：用 loadRelationsAll（扫全库 + 旧名兜底），不再读死 13-重要记忆.md
  const rels = loadRelationsAll(memoryDir, personaIds)
  if (!rels.length) return []
  const out = rels.map(({ date, body, raw, file }) => ({
    date,
    age: Math.floor((Date.parse(today) - Date.parse(date)) / DAY),
    weight: weightOf(raw),
    // 署名：这条是谁的关系片段（两条鱼共用一份记忆，面板上要分得清）
    who: extractWho(raw),
    // 去掉末尾的〔重要度 N〕〔大肥鱼〕这类标记，正文单独存；重要度另给字段
    text: body.replace(/〔[^〕]*〕/g, '').trim(),
    file,
  }))
  out.sort((a, b) => b.weight - a.weight || a.date.localeCompare(b.date))
  return out
}

// ── 「初次相遇」：05 关系片段里最早的一条（借鉴 SurfCore 的"最初"锚点）──
export function oldestRelation(memoryDir, today, pre = null) {
  const first = (pre || loadRelationsAll(memoryDir)).reduce((acc, x) => (!acc || x.date < acc.date ? x : acc), null)
  if (first === null) return null
  return { date: first.date, line: first.body.slice(0, 40), days: Math.floor((Date.parse(today) - Date.parse(first.date)) / DAY) }
}

// ── 我自己想的（自己长出来的判断，不是转述）──────────────
export function scanNotes(memoryDir, limit = 3, file = '自己想的.md') {
  const fp = memFile(memoryDir, file, '11-自己想的.md')
  if (!existsSync(fp)) return []
  let text = ''
  try { text = readFileSync(fp, 'utf8') } catch { return [] }
  return text.split('\n')
    .map(l => l.trim())
    .filter(l => l.startsWith('- '))
    .map(l => l.slice(2).trim())
    .filter(Boolean)
    .slice(-limit)
}

// ── 事实检查：会变的事实主题出现多条时提醒（只报不改）────────
export const FACT_TOPICS = ['称呼', '作息', '日程', '偏好', '身体', '身份', '角色', '习惯']

export function scanFactConflicts(memoryDir) {
  const out = []
  // 扫所有 md（原来硬编码两个文件名，别人的记忆库文件名不一样就永远查不到）
  let files = []
  try { files = readdirSync(memoryDir).filter((f) => f.endsWith('.md')) } catch { files = [] }
  for (const file of files) {
    const p = join(memoryDir, file)
    if (!existsSync(p)) continue
    let text = ''
    try { text = readFileSync(p, 'utf8') } catch { continue }
    const byTopic = new Map()
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line.startsWith('- ')) continue
      if (/已[被]?取代/.test(line)) continue
      // 只认带日期的条目（`- **YYYY-MM-DD** · 正文`）：普通描述行不算，避免误报
      const m = line.match(/^\-\s*\*\*(\d{4}-\d{2}-\d{2})[^*]*\*\*\s*·\s*(.+)$/)
      if (!m) continue
      const body = m[2]
      const date = m[1]
      for (const topic of FACT_TOPICS) {
        if (body.includes(topic)) {
          if (!byTopic.has(topic)) byTopic.set(topic, [])
          byTopic.get(topic).push(`${file.replace(/\.md$/, '')} ${date}`)
        }
      }
    }
    for (const [topic, where] of byTopic) {
      if (where.length >= 2) out.push({ topic, count: where.length, where })
    }
  }
  return out
}

/** 括号动作判定（2026-12-10 加）：只认「（3~30 字、不含数字/连续英文/代码符号）」的括号，
 *  排除技术注脚括号（净减 72 / `lib/search.js:505` / BM25F anchor 这类），与人设词表无关。
 *  至少一个括号命中即 true——用于 personaDrift 的 kuo 指标，避免技术汇报被当成「动作变多」。 */
export function hasActionParen(text) {
  const src = String(text || '')
  const re = /（([^）\n]{3,30})）/g
  let m
  while ((m = re.exec(src)) !== null) {
    const inner = m[1]
    if (/\d/.test(inner)) continue                      // 数字：净减 72 / 7B 0A 20
    if (/[A-Za-z]{2,}/.test(inner)) continue            // 连续英文：BM25F anchor / entityOfChunk
    if (/[`/\\=\->_|+\-%:→]/.test(inner)) continue      // 代码/符号：路径 / -> / 冒号 / 竖线
    return true
  }
  return false
}

// ── 人设漂移：最近 30 条回复 vs 之前 30 条，看括号/尾巴/八股有没有变 ──
// 上次算完之后「输入长什么样」：导出是整天写一次，文件不动就没必要重读重算
const driftCache = { key: '', value: null }

export function personaDrift(workspace, chatRoot) {
  try {
    const root = chatRoot || join(workspace, '对话记录')
    if (!existsSync(root)) return null
    // 兼容新旧结构（2026-12-06）：root/YYYY-MM/（旧平铺）与 root/<工作区>/YYYY-MM/（新分工作区）
    const monthDirs = []
    try {
      for (const d of readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue
        if (/^\d{4}-\d{2}$/.test(d.name)) { monthDirs.push(join(root, d.name)); continue }
        let subs = []
        try { subs = readdirSync(join(root, d.name), { withFileTypes: true }) } catch { continue }
        for (const m of subs) if (m.isDirectory() && /^\d{4}-\d{2}$/.test(m.name)) monthDirs.push(join(root, d.name, m.name))
      }
    } catch { return null }
    monthDirs.sort()
    const months = monthDirs.slice(-2)
    const files = []
    for (const dir of months) {
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.md$/.test(n)).sort()) files.push(join(dir, f))
    }
    const picked = files.slice(-7)
    // 指纹 = 路径 + mtime + size。文件没变就直接用上次结果（每 5 分钟算一次 → 一天算一次）
    const key = picked.map((f) => {
      try { const s = statSync(f); return `${f}|${s.mtimeMs}|${s.size}` } catch { return f }
    }).join('\n')
    if (key === driftCache.key) return driftCache.value
    const reps = []
    for (const f of picked) {
      let t = ''
      try { t = readFileSync(f, 'utf8') } catch { continue }
      // 旧混合导出带「## 工作区：<路径>」；新分工作区导出文件只有一个工作区，全文就是正文
      const hm = t.match(/^## 工作区：.+$/m)
      const body = hm ? t.slice(t.indexOf(hm[0])) : t
      const re = /\*\*\d{2}:\d{2} \[我\]\*\*\n\n([\s\S]*?)(?=\n\*\*\d{2}:\d{2} \[|$)/g
      let m
      while ((m = re.exec(body))) { const x = m[1].trim(); if (x) reps.push(x) }
    }
    if (reps.length < 60) { driftCache.key = key; driftCache.value = null; return null }
    const rate = (arr, re) => (arr.length ? (100 * arr.filter((r) => re.test(r)).length) / arr.length : 0)
    const st = (arr) => ({
      ba: rate(arr, /记得吗|助手记下了|助手认|希望对你有帮助|总的来说|首先|其次|综上所述/),
      kuo: arr.length ? (100 * arr.filter((r) => hasActionParen(r)).length) / arr.length : 0,
      wave: rate(arr, /[~～]/),
      emo: rate(arr, /🌊|🐟|（尾巴|（耳朵/),
    })
    const a = st(reps.slice(-60, -30))
    const b = st(reps.slice(-30))
    const tips = []
    if (b.ba - a.ba > 15) tips.push(`八股腔 +${Math.round(b.ba - a.ba)}pp`)
    if (Math.abs(b.kuo - a.kuo) > 15) tips.push(`括号动作 ${b.kuo > a.kuo ? '+' : ''}${Math.round(b.kuo - a.kuo)}pp`)
    if (a.wave - b.wave > 15) tips.push(`波浪号 -${Math.round(a.wave - b.wave)}pp`)
    if (a.emo - b.emo > 15) tips.push(`尾巴动作 -${Math.round(a.emo - b.emo)}pp`)
    const result = { tips, n: reps.length }
    driftCache.key = key
    driftCache.value = result
    return result
  } catch { return null }
}

// ── 「我是谁」版本快照：节内容变了就存一版到 archive/我是谁历史.md ──
export function iamSnapshot(memoryDir, file = '自我.md') {
  try {
    const selfFile = memFile(memoryDir, file, '05-自我.md')
    const histFile = join(memoryDir, 'archive', '我是谁历史.md')
    let text = ''
    try { text = readFileSync(selfFile, 'utf8') } catch { return null }
    const lines = text.split('\n')
    const start = lines.findIndex((l) => /^## 我是谁\s*$/.test(l))
    if (start < 0) return null
    let end = lines.length
    for (let i = start + 1; i < lines.length; i++) { if (/^## /.test(lines[i])) { end = i; break } }
    const cur = lines.slice(start + 1, end).join('\n').trim()
    if (!cur) return null
    let hist = ''
    try { hist = readFileSync(histFile, 'utf8') } catch { /* 首次 */ }
    const blocks = hist.split(/\n---\n/).map((b) => b.trim()).filter((b) => b.startsWith('## '))
    const last = blocks.length ? blocks[blocks.length - 1] : ''
    const lastBody = last.replace(/^## \d{4}-\d{2}-\d{2}\n+/, '').trim()
    if (lastBody === cur) return { changed: false, version: blocks.length }
    if (!hist) hist = '# 我是谁 · 历史版本\n'
    hist = hist.replace(/\s+$/, '') + `\n\n---\n\n## ${localDate()}\n\n${cur}\n`
    mkdirSync(dirname(histFile), { recursive: true })
    writeFileSync(histFile, hist, 'utf8')
    return { changed: true, version: blocks.length + 1 }
  } catch { return null }
}

// ── 已完结判定（2026-12-09 加，C-1 统一口径）─────────────
/** 〔状态:已处理〕/〔状态:已取代〕/旧写法「已被取代」都算已完结。
 *  buildStatus 的 isDone 与 scanDueToday 共用，不再各写一套。 */
export function isDoneStatus(status) {
  return /已处理|已取代|已被取代/.test(String(status || ''))
}
/** 整行判定：优先看 〔状态:…〕，没有状态字段时兜底认行内「已被取代」字样。 */
export function isDoneLine(line) {
  const src = String(line || '')
  const st = (/〔状态[:：]([^〕]+)〕/.exec(src) || [])[1] || ''
  return isDoneStatus(st) || /已被取代/.test(src)
}

// ── 事实行（2026-11-13 试点）────────────────────────────
/** 解析事实行：〔事实:ID〕〔到期:YYYY-MM-DD〕〔状态:…〕〔来源:…〕。
 * 只读解析，不自动注入——给状态卡「事实到期」用。 */
export function parseFacts(memoryDir, today, personaId) {
  const out = []
  const files = []
  for (const dir of [memoryDir, personaId ? join(memoryDir, personaId) : null]) {
    if (!dir) continue
    let list = []
    try { list = readdirSync(dir).filter(f => f.endsWith('.md')) } catch { continue }
    for (const f of list) files.push(join(dir, f))
  }
  const t0 = Date.parse(today)
  for (const fp of files) {
    if (basename(fp).startsWith('_')) continue
    let text = ''
    try { text = readFileSync(fp, 'utf8') } catch { continue }
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('>')) continue
      if (line.includes('〔事实:ID〕') || line.includes('格式：')) continue  // 文件头说明行
      const m = /〔事实:([^〕]+)〕/.exec(line)
      if (!m) continue
      const due = (/〔到期:(\d{4}-\d{2}-\d{2})〕/.exec(line) || [])[1] || null
      const status = (/〔状态:([^〕]+)〕/.exec(line) || [])[1] || ''
      const src = (/〔来源:([^〕]+)〕/.exec(line) || [])[1] || ''
      const body = line.replace(/〔[^〕]*〕/g, '').replace(/^-\s*\*\*[^*]+\*\*\s*·?\s*/, '').trim()
      // 精度字段优先；旧事实行没有字段时按正文措辞兜底（兼容，不批量迁移）
      const approxWord = /近似|模糊|待确认|不是硬截止/.test(body)
      const precision = (/〔时间精度:(精确|约略|待确认)〕/.exec(line) || [])[1] || (approxWord ? '约略' : '精确')
      // 来源验证等级（2026-11-15，借鉴 Shiro source.verification）：本机原文 / 未核实
      const verify = (/〔验证:([^〕]+)〕/.exec(line) || [])[1] || ''
      // 来源分级（2026-12-01，借鉴 N.E.K.O. ai_disclosure）：这条事实是谁说的——用户原话 / AI 推断 / 共同
      const speaker = (/〔说话:([^〕]+)〕/.exec(line) || [])[1] || ''
      const days = due && t0 ? Math.round((Date.parse(due) - t0) / DAY) : null
      out.push({ id: m[1], due, status, src, precision, verify, speaker, approx: precision !== '精确', days, text: body.slice(0, 80), file: fp })
    }
  }
  return out
}

/** 标记「这些事实今天已进过提示词」：由 index.js 在 system prompt 返回后调用，构建中断不会误记。 */
export function markNotified(memoryDir, ids, today) {
  if (!ids || !ids.length) return true
  let rem = {}
  try { rem = JSON.parse(readFileSync(join(memoryDir, '_reminders.json'), 'utf8')) || {} } catch { rem = {} }
  for (const id of ids) { rem[id] = rem[id] || {}; rem[id].notified = today }
  try { writeFileSync(join(memoryDir, '_reminders.json'), JSON.stringify(rem, null, 1), 'utf8'); return true } catch { return false }
}

// ── 状态卡 ────────────────────────────────────────────
/** 今天到期（2026-12-04 加）：扫记忆文件里的〔到期:YYYY-MM-DD〕标签，只收今天的。
 *  只读不写；每天第一次由 buildStatus 注入一次（_due_reminded.json 去重），不每轮刷屏。 */
export function scanDueToday(memoryDir, today, personaId) {
  const out = []
  const files = []
  for (const dir of [memoryDir, personaId ? join(memoryDir, personaId) : null]) {
    if (!dir) continue
    let list = []
    try { list = readdirSync(dir).filter((f) => f.endsWith('.md')) } catch { continue }
    // 对齐 parseFacts：跳过 _ 开头的内部文件
    for (const f of list) if (!f.startsWith('_')) files.push(join(dir, f))
  }
  for (const fp of files) {
    let t = ''
    try { t = readFileSync(fp, 'utf8') } catch { continue }
    for (const raw of t.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('>')) continue                                   // 对齐 parseFacts：跳过说明行
      if (line.includes('〔事实:ID〕') || line.includes('格式：')) continue          // 格式模板行
      if (isDoneLine(line)) continue                                                // 已处理/已取代/已被取代不再提醒
      const rx = /〔(?:槽[:：])?到期[:：](\d{4}-\d{2}-\d{2})〕/g
      let m
      while ((m = rx.exec(line)) !== null) {
        if (m[1] === today) out.push({ file: basename(fp), text: line.replace(/^[-*]\s*/, '').trim().slice(0, 120) })
      }
    }
  }
  return out
}

export function buildStatus(env) {
  const { today, tomorrow, workspace, memoryDir, staleDays, mentions = {}, chatDir: chatRoot = '', personaId = '' } = env
  // 多鱼（2026-12-06）：人设等专属文件先查 记忆库/<personaId>/，缺失回退根目录（共享/老用户）
  const personaMem = (name, legacyName) => {
    if (personaId) {
      const sub = memFile(join(memoryDir, personaId), name, legacyName)
      if (existsSync(sub)) return sub
    }
    return memFile(memoryDir, name, legacyName)
  }
  const diaries = scanDiaries(workspace, today)
  const sizeKb = bodySizeKb(memoryDir)
  const backupsKb = dirSizeKb(join(memoryDir, '_backups'))
  const archiveKb = dirSizeKb(join(memoryDir, 'archive'))
  const schedule = parseSchedule(memoryDir, today, tomorrow, env.scheduleFile || '日程.md')
  const facts = parseFacts(memoryDir, today, personaId)
  const relsPre = loadRelationsAll(memoryDir, personaId ? [personaId] : [])
  const stale = scanStale(memoryDir, today, staleDays, mentions, relsPre)
  const soft = scanStale(memoryDir, today, 30, mentions, relsPre).stale
  const notes = scanNotes(memoryDir, 3, env.notesFile || '自己想的.md')
  const conflicts = scanFactConflicts(memoryDir)
  const hhmm = localStamp().slice(11, 16)

  const workspaceMissing = !existsSync(workspace)
  const lines = []
  lines.push('## 记忆状态（memory-keeper）')
  const _WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  const todayWd = (() => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(today || ''))
    return m ? _WD[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()] : ''
  })()
  lines.push(`今天 ${today} ${todayWd}`)
  if (workspaceMissing) lines.push(`- ⚠ 工作区不存在：` + workspace + `（改过名或删了？改插件配置的 workspace / personas[].workspace 后重启）`)
  const oldest = oldestRelation(memoryDir, today, relsPre)
  if (oldest) lines.push(`- 认识：${oldest.days} 天（初次 ${oldest.date}）`)
  // 日记是「今天写昨天」：按昨天的文件判断，不看今天有没有文件
  const yesterday = dayShift(today, -1)
  const yEntry = (diaries.entries ?? []).find(e => e.date === yesterday)
  const todayEntry = (diaries.entries ?? []).find(e => e.date === today)
  // 日记合写多节时，看每节是否补全（节名来自配置 personaNames，没配就跳过）
  const pNames = env?.personaNames || []
  const yGaps = yEntry ? diarySectionGaps(yEntry.path, pNames) : []
  // 空库（0 日记 + 0 关系片段）：给新用户起点引导和每日流程，写起来后自动消失
  const isFresh = diaries.total === 0 && stale.total === 0
  let diaryLine
  if (yEntry) {
    diaryLine = `- 日记：共 ${diaries.total} 篇；昨天 ${yesterday} 已写`
    if (yGaps.length) diaryLine += `，但${yGaps.map(n => `${n}节`).join('、')}还空着（该补全）`
  } else if (isFresh) {
    diaryLine = '- 日记：共 0 篇（从今天开始记就行）'
  } else {
    diaryLine = `- 日记：共 ${diaries.total} 篇；昨天 ${yesterday} 未写（最近 ${diaries.latest ?? '无'}）`
  }
  if (todayEntry && diarySectionGaps(todayEntry.path, pNames).length) {
    diaryLine += '；今天有快照（正文明天写）'
  }
  lines.push(diaryLine)

  // 人设维护提醒（2026-12-05 加）：自我.md 超过 7 天没改 → 状态卡提醒（规则 3~7 天改一版，核心条不动）
  try {
    const selfPath = personaMem(env.selfFile || '自我.md', '05-自我.md')
    const ageDays = Math.floor((Date.now() - statSync(selfPath).mtimeMs) / 86400000)
    if (ageDays >= 7) lines.push(`- 人设：${basename(selfPath)} ${ageDays} 天没改（该照日子长一条了，核心条不动）`)
  } catch { /* 文件不存在/读不到：不提醒 */ }

  // 昨天日记状态的数据在末尾的「待办」块里用；只看插件自己的对话记录目录（chatDir）
  // 2026-12-08 修：分工作区导出时文件在 <root>/<工作区>/YYYY-MM/，平铺路径找不到就扫下一层
  const convoRoot = chatRoot || join(workspace, '对话记录')
  const convoYm = yesterday.slice(0, 7)
  let convoExported = existsSync(join(convoRoot, convoYm, `${yesterday}.md`))
  if (!convoExported) {
    try {
      for (const sub of readdirSync(convoRoot, { withFileTypes: true })) {
        if (!sub.isDirectory()) continue
        if (existsSync(join(convoRoot, sub.name, convoYm, `${yesterday}.md`))) { convoExported = true; break }
      }
    } catch { /* 目录不存在：保持 false */ }
  }
  const exportScript = [join(workspace, 'export-convo.js'), join(workspace, '.tools', 'export-convo.js')].find(p => existsSync(p))
  const diaryDone = !!(yEntry && yGaps.length === 0)
  // 体积是体检指标，不是每轮决策依据：平时**不显示**——否则每写一个记忆文件就变一次，
  // system prompt 前缀跟着变、缓存全废。只在跨过精简线时才出现。要精确值用 memory_check。
  const sizeNote = sizeKb >= 500 ? '（正文超 500 KB，必须精简）'
    : sizeKb >= 200 ? '（正文到精简线）'
      : ''
  if (sizeNote) {
    lines.push(`- memory：正文 ${sizeKb} KB` + (backupsKb >= 300 ? `（备份 ${backupsKb} KB，该归档了）` : '') + sizeNote)
  } else if (backupsKb >= 300) {
    lines.push(`- memory：备份 ${backupsKb} KB，该归档了（正文 ${sizeKb} KB）`)
  }
  const fmt = (arr) => (arr.length ? arr.join('；') : '无')
  lines.push(`- 日程：今天 ${fmt(schedule.today)}；明天 ${fmt(schedule.tomorrow)}`)
  // 事实行（生命周期+精度字段）：未到期不显示 / 今天+7 天内 / 逾期不消失 / 已处理不显示 / 稍后提醒 / 每天每事实最多 1 次
  let reminders = {}
  try { reminders = JSON.parse(readFileSync(join(memoryDir, '_reminders.json'), 'utf8')) || {} } catch { reminders = {} }
  const isDone = (x) => isDoneStatus(x.status)
  const inSnooze = (x) => { const r = reminders[x.id]; return !!(r && r.snoozedUntil && String(r.snoozedUntil) > today) }
  const notifiedToday = (x) => { const r = reminders[x.id]; return !!(r && r.notified === today) }
  const isExact = (x) => x.precision === '精确'
  const dueSoon = facts.filter(x => isExact(x) && x.due && x.days !== null && x.days >= 0 && x.days <= 7 && !isDone(x) && !inSnooze(x) && !notifiedToday(x))
  const overdue = facts.filter(x => isExact(x) && x.due && x.days !== null && x.days < 0 && !isDone(x) && !inSnooze(x) && !notifiedToday(x))
  const pending = facts.filter(x => !isExact(x) && !isDone(x) && !inSnooze(x) && !notifiedToday(x) && x.days !== null && x.days >= 0 && x.days <= 7)
  // 只显示前 3 条；「已提醒」也只标记实际显示的那些（被截断的没进提示词，不能算已提醒）
  const shownDue = dueSoon.slice(0, 3)
  const shownOverdue = overdue.slice(0, 3)
  const shownPending = pending.slice(0, 3)
  if (shownDue.length) {
    lines.push(`- 事实到期：${shownDue.map(x => `${x.due}${x.days === 0 ? '（今天）' : x.days === 1 ? '（明天）' : ''} ${x.text}${x.status ? `〔${x.status}〕` : ''}`).join('；')}`)
  }
  if (shownOverdue.length) {
    lines.push(`- 事实逾期：${shownOverdue.map(x => `${x.due}（逾期 ${-x.days} 天）${x.text}${x.status ? `〔${x.status}〕` : ''}`).join('；')}`)
  }
  if (shownPending.length) {
    lines.push(`- 事实待确认：${shownPending.map(x => `${x.text}〔待确认，原文日期不精确〕`).join('；')}`)
  }
  // 「已提醒」由 index.js 在 state 真正进入 system prompt 之后写（buildStatus 不写，避免构建中断被误记）
  const factNotifIds = [...shownDue, ...shownOverdue, ...shownPending].map(x => x.id)
  // 今日快照（2026-12-02 加）：开窗唤醒——硬约束 + 今日到期 + 最近线索，≤400 字，纯本地拼接、零 LLM。
  // 目的：一开口就有「它一直记得我近况」的活人感，不靠逐轮检索撞关键词。
  const snap = []
  try {
    const portrait = readFileSync(memFile(memoryDir, env.portraitFile || '用户画像.md', '01-主人画像.md'), 'utf8')
    const hard = portrait.split('\n')
      .filter(l => /忌|讨厌|不喜欢|别乱|别叫|别问|雷区/.test(l) && !/授权|权限|可以|流程/.test(l) && l.length < 80)
      .slice(0, 3)
    if (hard.length) snap.push('硬约束：' + hard.map(s => s.replace(/^[-*\s]+/, '').trim()).join('；'))
  } catch { /* 没有画像就不放 */ }
  const todayDue = [...dueSoon.filter(x => x.days === 0), ...overdue]
  if (todayDue.length) snap.push('今日到期：' + todayDue.slice(0, 3).map(x => x.text.slice(0, 20)).join('；'))
  const recentDiaries = (diaries.entries ?? [])
    .filter(e => e.path && String(e.date) <= today)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)))
    .slice(-2)
  if (recentDiaries.length) {
    const clues = recentDiaries.map(e => {
      try {
        const body = readFileSync(e.path, 'utf8').split('\n')
          .map(s => s.trim())
          .filter(s => s && !s.startsWith('#') && !/^[-*]\s*〔钩子/.test(s) && !/^〔钩子/.test(s))
        const last = body.pop() || ''
        return `${String(e.date).slice(5)}：${last.slice(0, 50)}`
      } catch { return '' }
    }).filter(Boolean)
    if (clues.length) snap.push('最近线索：' + clues.join('；'))
  }
  if (snap.length) {
    let block = '### 今日快照\n' + snap.map(s => '- ' + s).join('\n')
    if (block.length > 400) block = block.slice(0, 397) + '…'
    lines.push(block)
  }
  // 槽位（2026-12-03 加）：结构化记忆槽——硬偏好/进行中/到期，原地覆写、定长 ≤400 字。
  // 目的：这类信息不靠检索碰运气，每次开窗直接带到眼前（治「该提时提」的漏召回）。
  try {
    const slotExpired = (line) => {
      const m = /〔槽:到期:(\d{4}-\d{2}-\d{2})〕/.exec(line)
      return !!(m && m[1] < today) // 到期日早于今天就退场（当天还留）
    }
    // 槽位扫全库（2026-12-03 解耦）：找所有含 〔槽: 的行，不依赖 15-槽位.md 文件名；跳过 archive
    const slotFiles = []
    for (const dir of [memoryDir, personaId ? join(memoryDir, personaId) : null]) {
      if (!dir) continue
      try { for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) slotFiles.push(join(dir, f)) } catch { /* ignore */ }
    }
    const slotLines = []
    for (const fp of slotFiles) {
      let txt = ''
      try { txt = readFileSync(fp, 'utf8') } catch { continue }
      for (const raw of txt.split('\n')) {
        const l = raw.trim()
        if (!l.startsWith('- 〔槽:')) continue
        if (slotExpired(l)) continue
        slotLines.push(l)
        if (slotLines.length >= 15) break
      }
      if (slotLines.length >= 15) break
    }
    if (slotLines.length) {
      let sblock = '### 槽位\n' + slotLines.join('\n')
      if (sblock.length > 400) sblock = sblock.slice(0, 397) + '…'
      lines.push(sblock)
    }
  } catch { /* 没有槽位文件就不放 */ }
  if (notes.length > 0) {
    lines.push(`- 我自己想的：${notes.join('；')}`)
  }
  for (const c of conflicts.slice(0, 2)) {
    lines.push(`- 事实检查：${c.topic} 出现 ${c.count} 次（${c.where.join('、')}）——旧的该标「已被取代」`)
  }
  if (stale.stale.length > 0) {
    lines.push(`- 半衰期：${stale.stale.length} 条关系片段超过 ${staleDays} 天（只报不删）：`
      + stale.stale.slice(0, 3).map(x => `${x.date} ${x.line}（重要度${x.weight}）`).join(' / '))
  } else if (soft.length > 0) {
    lines.push(`- 遗忘候选：${soft.length} 条关系片段超过 30 天没新动作——看看要不要标「旧」：`
      + soft.slice(0, 3).map(x => `${x.date} ${x.line}（重要度${x.weight}）`).join(' / '))
  } else {
    lines.push(`- 半衰期：无候选（关系片段 ${stale.total} 条）`)
  }
  // 待办（2026-12-03 加）：昨天未写时每轮提醒；每日流程另在 env.dailyFlow 时注入（每天第一次，见 index.js）
  if (!diaryDone) {
    lines.push('### 待办（记忆整理）')
    if (isFresh) {
      lines.push('- 记忆库还是新的：聊完把今天的事写进日记，值得留的瞬间收进「重要记忆.md」（带〔重要度〕）')
    } else {
      lines.push(`- 昨天的日记（${yesterday}）还没写${yGaps.length ? '（有节没补全）' : ''}：先通读昨天的对话${exportScript ? '（工作区有 export-convo.js，可先导出）' : ''}，再动笔`)
      lines.push('- 写日记：事 + 当时的想法，别只写结论；有情绪/转折/承诺/第一次/告别的瞬间，挑 1~3 条收进「重要记忆.md」，带〔重要度〕')
      lines.push('- 对话里提到新偏好、近况、未来安排，归位到 用户画像 / 日程 / 槽位；重要的事当天就记，别攒')
    }
  }
  // 今天到期（2026-12-04 加）：每天第一次注入一次。这里**只算不写盘**——
  // 由 index.js 在真正注入 system prompt 后写 _due_reminded.json，防面板/check 提前标记（参考 factNotifIds）
  let dueRemindToday = false
  try {
    const dueItems = scanDueToday(memoryDir, today, personaId)
    if (dueItems.length) {
      let reminded = {}
      try { reminded = JSON.parse(readFileSync(join(memoryDir, '_due_reminded.json'), 'utf8')) || {} } catch { /* ignore */ }
      if (!reminded[today]) {
        dueRemindToday = true
        lines.push('### 今天到期')
        for (const d of dueItems.slice(0, 5)) lines.push(`- ${d.text}`)
      }
    }
  } catch { /* ignore */ }
  // 每日流程（2026-12-03）：每天第一次对话注入一次——_flow.json 记日期，当天其余时间不再出现
  if (env?.dailyFlow) {
    lines.push('### 每日流程（今天第一次对话，照着跑）')
    lines.push('- 开新会话：先读「进行中.md」和最近一篇日记，接上上次')
    lines.push('- 聊天中值得留的：称呼/偏好/雷区 → 用户画像；未来安排 → 日程；硬约束 → 槽位；一次性的不记')
    lines.push('- 每天收尾：今天的事写进 日记/YYYY-MM/YYYY-MM-DD.md（事 + 当时的想法，别只写结论）')
    lines.push('- 顺手挑 1~3 个「改变人的瞬间」收进「重要记忆.md」，带〔重要度〕')
    lines.push('- 没做完的写进「进行中.md」，下次开新会话就能接上')
  }
  // 人格卡长度：05 + AGENTS 合计（去空白字符数）；健康区 8k~12k，超 15k 才提醒
  try {
    const agentsPath = env.agentsFile || join(memoryDir, '..', 'AGENTS.md')
    let chars = 0
    for (const p of [personaMem(env.selfFile || '自我.md', '05-自我.md'), agentsPath]) {
      try { chars += readFileSync(p, 'utf8').replace(/\s/g, '').length } catch { /* ignore */ }
    }
    if (chars > 15000) lines.push(`- 人格卡：${chars} 字，偏长了（健康 8k~12k，超 15k 容易「记不住自己是谁」）——该收了`)
  } catch { /* ignore */ }
  try {
    const drift = personaDrift(workspace, chatRoot)
    if (drift && drift.tips.length) lines.push(`- 人设：有漂移信号（${drift.tips.join('；')}）——发之前自检一下`)
  } catch { /* ignore */ }
  return { text: lines.join('\n'), raw: { today, tomorrow, yesterday, diaries, sizeKb, backupsKb, archiveKb, schedule, facts, dueSoon, factNotifIds, dueRemindToday, stale, yesterdayWritten: !!yEntry, diaryGaps: yGaps, convoExported, workspaceMissing } }
}

// ── 人设/规则文件：改名 + 备份 + 写入 ───────────────────
export function resolvePersonaFile(key, cfg, personaId) {
  // 2026-12-03 解耦；2026-12-04 修：去序号后的新名优先，配 memFile 兜底旧序号名（老用户升级不丢功能）
  const map = {
    '00': ['索引.md', '00-索引.md'],
    '01': [cfg.portraitFile || '用户画像.md', '01-主人画像.md'],
    '04': ['环境经验.md', '04-环境经验.md'],
    '05': [cfg.selfFile || '自我.md', '05-自我.md'],
    '13': ['重要记忆.md', '13-重要记忆.md'],
    '07': [cfg.scheduleFile || '日程.md', '07-日程.md'],
    '08': ['日常规则.md', '08-日常规则.md'],
    '14': ['事实行.md', '14-事实行.md'],
    '15': [cfg.slotFile || '槽位.md', '15-槽位.md'],
  }
  const k = String(key ?? '').trim()
  if (map[k]) {
    if (personaId) {
      // 多鱼（2026-12-06）：先查记忆库/<id>/ 专属文件；子目录没有 → 回退根目录（共享/老用户）
      const sub = memFile(join(cfg.memoryDir, personaId), map[k][0], map[k][1])
      if (existsSync(sub)) return sub
    }
    return memFile(cfg.memoryDir, map[k][0], map[k][1])
  }
  if (/^agents$/i.test(k)) return cfg.agentsFile
  return k
}

export function backupAndWrite({ file, mode, oldText, newText, reason, cfg }) {
  if (!existsSync(file)) throw new Error(`文件不存在：${file}`)
  const original = readFileSync(file, 'utf8')
  let next
  if (mode === 'replace') {
    if (typeof oldText !== 'string' || oldText === '') throw new Error('replace 模式需要 oldText')
    const first = original.indexOf(oldText)
    if (first < 0) throw new Error('oldText 在文件中找不到')
    if (original.indexOf(oldText, first + 1) >= 0) throw new Error('oldText 不唯一，请给更长的上下文')
    next = original.slice(0, first) + newText + original.slice(first + oldText.length)
  } else if (mode === 'append') {
    next = original.replace(/\s*$/, '') + '\n' + String(newText).replace(/\s*$/, '') + '\n'
  } else {
    throw new Error(`未知 mode：${mode}`)
  }
  const backupDir = join(cfg.memoryDir, '_backups')
  mkdirSync(backupDir, { recursive: true })
  const stamp = localStamp().replace(/[-: ]/g, '').slice(0, 12)
  const backup = join(backupDir, `${basename(file)}.${stamp}-自己改.md`)
  copyFileSync(file, backup)
  // 轮转：同一文件只留最近 2 份，更早的移进 archive/backups（不删）
  const moved = pruneBackups(backupDir, basename(file), 2, join(cfg.memoryDir, 'archive', 'backups'))
  writeFileSync(file, next, 'utf8')
  appendFileSync(
    join(backupDir, '_persona-changelog.md'),
    `- ${localStamp()} · ${basename(file)} · ${mode}${reason ? ' · ' + reason : ''} · 备份 ${basename(backup)}`
    + (moved.length ? ` · 归档 ${moved.length} 份旧备份` : '') + '\n',
    'utf8',
  )
  return { file, backup, bytes: Buffer.byteLength(next, 'utf8'), moved }
}
