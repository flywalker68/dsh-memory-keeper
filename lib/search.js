// memory-keeper / search.js — 轻量本地检索：bigram 分词 + 词频打分（零依赖、零模型）
// 思路借鉴 feiyu-memory 的倒排索引 + dsh-fish-memory 的词表分级，但简化成"现算+打分"，
// 索引只存文本块（不存词表），检索时对候选块现算 bigram，几千块毫秒级。

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync, copyFileSync, unlinkSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { createHash } from 'node:crypto'
import { decodeSessionFile, textOf, isNoise } from './recall.js'

// ── 提及记录（回忆强化）：检索命中一次，计数 +1；被提得多的记忆不该那么快被忘 ──
// 本机今天（YYYY-MM-DD）：到期标签默认口径（测试可传 opts.today 覆盖，保证确定性）
function localDateStr() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
// UTF-16 代理对安全截断（2026-12-08 加）：普通中英文与原 .slice 字节一致，只在 emoji 代理对边界微调
function safeSlice(str, start, end) {
  const s = String(str ?? '')
  let a = Math.max(0, start | 0)
  let b = Math.min(s.length, end | 0)
  if (a > 0 && a < s.length) {
    const c = s.charCodeAt(a)
    if (c >= 0xDC00 && c <= 0xDFFF) a += 1
  }
  if (b > 0 && b < s.length) {
    const c = s.charCodeAt(b - 1)
    if (c >= 0xD800 && c <= 0xDBFF) b -= 1
  }
  return a < b ? s.slice(a, b) : ''
}
export function mentionKey(file, text) {
  let t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (t.length > 30) {
    // 30 字内找最后一个标点断，别把"助手"切成只剩一个"人"
    const cut = Math.max(
      t.lastIndexOf('。', 30), t.lastIndexOf('！', 30), t.lastIndexOf('？', 30),
      t.lastIndexOf('，', 30), t.lastIndexOf('；', 30), t.lastIndexOf('：', 30), t.lastIndexOf(' ', 30),
    )
    t = safeSlice(t, 0, cut > 10 ? cut + 1 : 30) + '…'
  }
  return file + '::' + t
}

export function loadMentions(file) {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
  } catch { /* ignore */ }
  return {}
}

export function saveMentions(file, data) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
    return true
  } catch { return false }
}

export function bumpMentions(data, results, now = Date.now()) {
  for (const r of results) {
    const key = mentionKey(r.file, r.text)
    const cur = data[key] ?? { count: 0, last: 0 }
    cur.count += 1
    cur.last = now
    data[key] = cur
  }
  return data
}

/** 这条记忆被提过几次（用于遗忘候选过滤） */
export function mentionCount(mentions, file, text) {
  const key = mentionKey(file, text)
  return mentions[key]?.count ?? 0
}

/** 记一次「想起」：只更新最近搜索命中时间，不涨提及次数（自动信号，免手标） */
export function markSeen(mentions, results, now = Date.now()) {
  for (const r of results) {
    const key = mentionKey(r.file, r.text)
    const cur = mentions[key] ?? { count: 0, last: 0 }
    cur.lastSearch = now
    mentions[key] = cur
  }
  return mentions
}

/** 这条记忆最近一次被搜索命中的时间（没有就 0） */
export function mentionLastSearch(mentions, file, text) {
  return mentions[mentionKey(file, text)]?.lastSearch ?? 0
}

/**
 * 有效提及：用户消息里真的说到某条记忆（共享 ≥2 个 2 字词）才 +1。
 * 助手自己搜索、复述、摘要都不算——防虚增。
 */
export function bumpByUserText(mentions, userText) {
  const ug = grams(userText)
  if (ug.size === 0) return []
  const hit = []
  const now = Date.now()
  for (const key of Object.keys(mentions)) {
    const text = key.split('::')[1] ?? ''
    const kg = grams(text)
    let common = 0
    for (const g of kg.keys()) if (ug.has(g)) common++
    if (common >= 2) {
      mentions[key].count += 1
      mentions[key].last = now
      hit.push(key)
    }
  }
  return hit
}

const STOP = new Set(['的', '了', '是', '在', '和', '就', '都', '而', '及', '与', '着', '过', '也', '不', '有', '这', '那', '我', '你', '他', '她', '它', '们', '上', '下', '里', '会', '要', '把', '被', '让', '给', '对', '从', '到', '为', '以', '之', '其', '或', '很', '太', '更', '最', '又', '还', '再', '只', '才', '能', '可', '没', '想', '说', '做', '一', '个'])

/** 中文按标点/空白切段后取 2 字滑窗；单字段也收（低权重兜底）；英文/数字取单词。返回 Map<gram, count> */
export function grams(text) {
  const out = new Map()
  const s = String(text ?? '').toLowerCase()
  for (const w of s.match(/[a-z0-9_]{2,}/g) ?? []) out.set(w, (out.get(w) ?? 0) + 1)
  for (const seg of s.split(/[^\u4e00-\u9fff]+/)) {
    if (seg.length === 1) {
      if (!STOP.has(seg)) out.set(seg, (out.get(seg) ?? 0) + 1)
      continue
    }
    if (seg.length < 2) continue
    for (let i = 0; i + 2 <= seg.length; i++) {
      const g = seg.slice(i, i + 2)
      if (STOP.has(g)) continue
      out.set(g, (out.get(g) ?? 0) + 1)
    }
  }
  return out
}

const SKIP_DIRS = new Set(['_backups', 'archive', 'node_modules', '.git', '对话记录'])

// ── 对话记录（最近 7 天）特殊索引：按"**HH:MM [角色]**"切消息块 ──
const TZ = 'Asia/Shanghai'
function dateStr(ms) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms)
}
const CHAT_HEADER = /^\*\*\d{2}:\d{2} \[.+\]\*\*$/

export function chatChunks(file, text, maxChars = 300) {
  // 对话记录的文件名就是日期（2026-11-06.md）——聊天块没有行首日期，日期只能从文件名来，
  // 否则 beforeDate 对聊天块完全失效
  const fileDate = (String(file).match(/(\d{4}-\d{2}-\d{2})\.md$/) || [])[1] || null
  const lines = text.split('\n')
  const out = []
  let cur = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (CHAT_HEADER.test(line)) {
      if (cur) out.push(cur)
      cur = { file, line: i + 1, text: line }
    } else if (cur) {
      if (line && !line.startsWith('#') && !/^[-=*═─]{3,}$/.test(line)) {
        cur.text += ' ' + line
      }
    }
  }
  if (cur) out.push(cur)
  return out
    .filter(c => c.text.length >= 6)
    // maxChars 默认 300：buildIndex 走默认值，索引里的 text 一个字节都不变（chunkKey = md5(text)，
    // 一动它向量全废）。readChatChunks 显式传大值——那条路只给 chat_search 现读现切、不进索引。
    .map(c => {
      const item = { ...c, text: c.text.slice(0, maxChars) }
      if (fileDate) item.date = fileDate
      return item
    })
}

/** 读最近 N 天的对话记录，切成消息块（不建常驻索引，现读现切——chat_search 用） */
export function readChatChunks(workspace, days = 7, rootDir) {
  const root = rootDir || join(workspace, '对话记录')
  if (!existsSync(root)) return []
  const floor = dateStr(Date.now() - days * 86400000)
  const chunks = []
  const seenDays = new Set()
  const collect = (sub, fromOld) => {
    let files = []
    try { files = readdirSync(sub) } catch { return }
    for (const f of files) {
      const mm = f.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
      if (!mm || mm[1] < floor) continue
      if (fromOld && seenDays.has(mm[1])) continue // 新结构已有该日期 → 旧混合文件跳过（防重复）
      if (!fromOld) seenDays.add(mm[1])
      let text = ''
      try { text = readFileSync(join(sub, f), 'utf8') } catch { continue }
      chunks.push(...chatChunks(join(sub, f), text, 2000))
    }
  }
  let ents = []
  try { ents = readdirSync(root, { withFileTypes: true }) } catch { return [] }
  // 先收集新结构（root/<工作区>/YYYY-MM/），再收旧混合（root/YYYY-MM/）——旧里被覆盖的日期跳过
  for (const m of ents) {
    if (!m.isDirectory() || /^\d{4}-\d{2}$/.test(m.name)) continue
    const p1 = join(root, m.name)
    let subs = []
    try { subs = readdirSync(p1, { withFileTypes: true }) } catch { continue }
    for (const mm of subs) {
      if (mm.isDirectory() && /^\d{4}-\d{2}$/.test(mm.name)) collect(join(p1, mm.name), false)
    }
  }
  for (const m of ents) {
    if (m.isDirectory() && /^\d{4}-\d{2}$/.test(m.name)) collect(join(root, m.name), true)
  }
  return chunks
}

/** 读某一天的对话记录（date: YYYY-MM-DD）；rootDir 可显式指定对话记录根目录（默认 workspace/对话记录）。
 *  兼容新旧结构：root/YYYY-MM/（旧混合） + root/<工作区>/YYYY-MM/（新分工作区，多工作区同日合并）。 */
export function readChatDay(workspace, date, rootDir) {
  const root = rootDir || join(workspace, '对话记录')
  const month = String(date).slice(0, 7)
  const fresh = []
  const old = join(root, month, `${date}.md`)
  try {
    for (const m of readdirSync(root, { withFileTypes: true })) {
      if (!m.isDirectory() || /^\d{4}-\d{2}$/.test(m.name)) continue
      const p = join(root, m.name, month, `${date}.md`)
      if (existsSync(p)) fresh.push(p)
    }
  } catch { /* ignore */ }
  const candidates = fresh.length ? fresh : [old] // 新结构优先（旧混合仅当新结构缺失时回退）
  const chunks = []
  for (const file of candidates) {
    if (!existsSync(file)) continue
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { continue }
    chunks.push(...chatChunks(file, text, 2000))
  }
  return chunks
}

/** 日期加减（YYYY-MM-DD） */
export function shiftDate(date, delta) {
  return dateStr(Date.parse(date + 'T00:00:00+08:00') + delta * 86400000)
}

// ── 兜底：直接读会话日志里某一天的对话 ────────────────────
// 对话记录是**次日**导出的，所以「今天/刚才」在导出文件里根本没写。
// 这条路径不依赖导出：解会话日志的 zstd，把那天的人话捞成和 readChatDay 一样的块。
const STAMP = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false,
})

/** 会话目录名：`D:\deepseek harness\工作区` → `--D-deepseek~0020harness-~5DE5~4F5C~533A--` */
export function encodeSessionDir(workspace) {
  const s = String(workspace).replace(/:/g, '').replace(/[\\/]/g, '-')
  let out = ''
  for (const ch of s) {
    out += /[A-Za-z0-9-]/.test(ch) ? ch : '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')
  }
  return `--${out}--`
}

/** 从会话日志读某一天的对话（导出文件缺失时用）；找不到返回空数组 */
export function readChatDayFromLog(workspace, date) {
  const root = join(homedir(), '.dsh', 'sessions', encodeSessionDir(workspace))
  if (!existsSync(root)) return []
  let dirs = []
  try { dirs = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return [] }
  const chunks = []
  const seen = new Set()
  const floor = Date.parse(date + 'T00:00:00+08:00')
  for (const d of dirs) {
    const file = ['session.v4.jsonl.zstd', 'session.v4.jsonl'].map((f) => join(root, d.name, f)).find((p) => existsSync(p))
    if (!file) continue
    // 那天开始后就再没写过的会话，不可能有那天的内容——先跳过，省掉解压和解析
    try { if (statSync(file).mtimeMs < floor) continue } catch { continue }
    let records = []
    try { records = decodeSessionFile(file) } catch { continue }
    for (const r of records) {
      if (r.type !== 'user/message' && r.type !== 'assistant/message') continue
      if (typeof r.time !== 'number' || typeof r.seq !== 'number') continue
      const stamp = STAMP.format(r.time)
      if (stamp.slice(0, 10) !== date) continue
      const t = (textOf(r.data?.message) || '').trim()
      if (t.length < 6 || isNoise(t)) continue
      const key = `${r.seq}|${t.slice(0, 40)}`
      if (seen.has(key)) continue
      seen.add(key)
      chunks.push({
        file: `${basename(file)}·${d.name.slice(-8)}`,
        line: r.seq,
        // 不建常驻索引、现读现切，所以这里放开截断不影响 memory_search 的索引与排序；
        // 300 会把一段长消息拦腰砍断，"那时原话说了什么"就永远只看得见前半截。
        text: `[${stamp.slice(11, 16)}] ${r.type === 'user/message' ? '用户' : '我'}: ${t.slice(0, 2000)}`,
      })
    }
  }
  chunks.sort((a, b) => a.line - b.line)
  return chunks
}

/** 中文数字 → 整数（支持 三 / 十 / 十二 / 二十 / 二十三） */
function cnNum(s) {
  const d = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const t = String(s)
  if (t === '十') return 10
  let m = t.match(/^十([一二三四五六七八九])$/)
  if (m) return 10 + d[m[1]]
  m = t.match(/^([一二两三四五六七八九])十([一二三四五六七八九])?$/)
  if (m) return d[m[1]] * 10 + (m[2] ? d[m[2]] : 0)
  return d[t] || 0
}

/** 从查询里认日期指向：绝对日期 / 昨天前天大前天 / N 天前（阿拉伯与中文）/ 上周 / 上个月；认不出返回 null */
export function resolveQueryDate(query, today = dateStr(Date.now())) {
  const q = String(query || '')
  if (/大前天/.test(q)) return shiftDate(today, -3)
  if (/前天/.test(q)) return shiftDate(today, -2)
  if (/昨天|昨晚|昨儿/.test(q)) return shiftDate(today, -1)
  if (/今天|今晚|刚才|刚刚|今早/.test(q)) return today
  // N 天前（阿拉伯数字，如 3天前 / 15 天前）
  let m = q.match(/(\d{1,3})\s*天前/)
  if (m) return shiftDate(today, -Number(m[1]))
  // N 天前（中文数字，如 三天前 / 前两天 / 十天前）
  m = q.match(/([一二两三四五六七八九十]{1,3})\s*天前/)
  if (m) {
    const n = cnNum(m[1])
    if (n > 0) return shiftDate(today, -n)
  }
  // N 周前 / N 个星期前 → N×7 天前（如 一周前 / 两周前 / 3周前）
  m = q.match(/(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:个)?\s*(?:星期|礼拜|周)前/)
  if (m) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : cnNum(m[1])
    if (n > 0) return shiftDate(today, -n * 7)
  }
  // N 个月前 → N×30 天前（近似）
  m = q.match(/(\d{1,2}|[一二两三四五六七八九十]{1,2})\s*(?:个)?月前/)
  if (m) {
    const n = /^\d+$/.test(m[1]) ? Number(m[1]) : cnNum(m[1])
    if (n > 0) return shiftDate(today, -n * 30)
  }
  // 半个月前 → 15 天前
  if (/半个月前/.test(q)) return shiftDate(today, -15)
  // 上上周 / 上周 / 上星期 / 上礼拜 → 14 / 7 天前
  if (/上上(个)?(星期|礼拜|周)/.test(q)) return shiftDate(today, -14)
  if (/上(个)?(星期|礼拜|周)|上周/.test(q)) return shiftDate(today, -7)
  // 上个月 → 30 天前进（近似；要精确月份得另算）
  if (/上个?月/.test(q)) return shiftDate(today, -30)
  m = q.match(/(\d{4}-\d{2}-\d{2})/)
  if (m) return m[1]
  m = q.match(/(\d{1,2})月(\d{1,2})[日号]/)
  if (m) return `${today.slice(0, 4)}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`
  m = q.match(/(^|[^\d])(\d{1,2})-(\d{1,2})([^\d]|$)/)
  if (m) return `${today.slice(0, 4)}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`
  return null
}

/**
 * 遍历「会被索引进来的文件」——buildIndex / sourceFingerprint / loadOrBuild 三处共用，
 * 避免三个地方各写一份过滤规则然后慢慢漂移（2026-11-11 抽出来）。
 */
function forEachIndexableFile(dirs, recentChatDays, cb) {
  const chatFloor = dateStr(Date.now() - recentChatDays * 86400000)
  const walk = (dir) => {
    if (!existsSync(dir)) return
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const p = join(dir, ent.name)
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue
        walk(p)
        continue
      }
      if (!ent.name.endsWith('.md')) continue
      // 文件名里的日期（日记 2026-11-06.md / 对话记录 2026-11-06.md）——块内没写行首日期时兜底
      const fileDate = (ent.name.match(/^(\d{4}-\d{2}-\d{2})\.md$/) || [])[1] || null
      const isChat = dir.includes('对话记录')
      if (isChat) {
        // 只索引最近 N 天的对话记录（文件名即日期）
        const m = ent.name.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
        if (!m || m[1] < chatFloor) continue
      }
      cb(p, { isChat, fileDate })
    }
  }
  for (const d of dirs) walk(d)
}

/** 单个文件切块：对话记录按消息切，普通 .md 按行切。buildIndex 与增量重建共用。 */
function chunksOfFile(p, text, isChat, fileDate) {
  if (isChat) return chatChunks(p, text).map((c) => ({ ...c }))
  const chunks = []
  let lastHeading = ''
  text.split('\n').forEach((line, i) => {
    const t = line.trim()
    // 标题行不进索引，但记下来做 carry（标题/上行继承，2026-12-05 加）：
    // 「## 换显卡」下面的「折腾了一晚上终于点亮了」单看无主语，词面靠 carry 才搜得到。
    const hm = /^#{1,3}\s+(.+)$/.exec(t)
    if (hm) lastHeading = hm[1].trim().slice(0, 40)
    if (t.length < 6 || t.startsWith('#') || /^[-=*═─]{3,}$/.test(t)) return
    if (t.startsWith('>')) return
    // 已被标记取代的旧条目不再进索引，免得翻旧账翻到过时版本
    if (t.includes('已被取代')) return
    // 日期字段：只在块开头匹配，兼容几种写法
    //   ① `- **2026-11-04** · 正文`
    //   ② `- **2026-11-03 · 标题**：正文`
    //   ③ `- **2026-11-04 续** · 正文`（带「续」）
    //   ④ `- **2026-10-29 08:40** · 正文`（带时间）
    //   ⑤ `- 2026-10-30 · 正文`（没加粗）
    //   ⑥ `| 2026-11-02 周一 | 表格行 ... |`
    // 括号里的日期（如 `- **授权（2026-10-26）**`）和正文中段的日期**不提取**——那是引用，不是块的时间
    // 日期：块内行首日期优先（更精确，且不误提正文引用的日期），文件名日期兜底。
    // 11-05 记过「文件名优先」，但块内行首已经只匹配行首，不会被正文引用带偏；
    // 反过来若用文件名覆盖，日记里引用旧事的条目会被标成写日记那天，反而错。
    const d = lineDate(t) || fileDate
    // （行首日期正则的唯一实现在 lineDate；返回层也用它，避免两处各写一份）
    const chunk = { file: p, line: i + 1, text: t.slice(0, 300) }
    if (lastHeading) chunk.carry = lastHeading
    if (d) chunk.date = d
    chunks.push(chunk)
  })
  return chunks
}

/** 文档频率：每个 gram 出现在多少块里（IDF 用：越稀有越值钱） */
function dfOfChunks(chunks) {
  const df = new Map()
  const tx = (c) => c.text + (c.carry ? ' ' + c.carry : '')
  for (const c of chunks) {
    for (const g of grams(tx(c)).keys()) df.set(g, (df.get(g) ?? 0) + 1)
  }
  return Object.fromEntries(df)
}

// ── 实体索引（2026-12-03 加，借鉴大佬框架第①层）──
// 只收高辨识度实体：〔钩子：…〕里的词、引号里的短名、书名号。泛词一律不收（防稀释召回）。
// 宁可漏、不乱并——实体表里塞进「插件」「今天」这种词，反而把召回搅浑。
const ENTITY_GENERIC = new Set(['今天', '昨天', '明天', '现在', '之前', '之后', '时候', '时间', '事情', '东西', '问题', '记忆', '日记', '插件', '比赛', '一个', '这个', '那个', '什么', '怎么', '我们', '你们', '他们', '它们', '自己', '大家', '有的', '没有', '可以', '应该', '需要', '觉得', '知道', '记得', '忘了'])
const ENTITY_BAD = /[，。！？；：、,.!?;:\s]/
/** 从一段文本抽高辨识度实体（导出供测试） */
export function entityOfChunk(text) {
  const out = new Set()
  const t = String(text || '')
  for (const m of t.matchAll(/〔钩子[：:]([^〕]+)〕/g)) {
    for (const p of m[1].split(/[、，,;；\s]/)) {
      const x = p.trim()
      if (x.length >= 2 && x.length <= 12 && !ENTITY_GENERIC.has(x)) out.add(x)
    }
  }
  for (const m of t.matchAll(/[「『]([^」』]{2,10})[」』]/g)) {
    const x = m[1].trim()
    if (!ENTITY_GENERIC.has(x) && !ENTITY_BAD.test(x)) out.add(x)
  }
  for (const m of t.matchAll(/《([^》]{2,20})》/g)) {
    const x = m[1].trim()
    if (x) out.add(x)
  }
  return [...out]
}
export function entityIndexOf(chunks) {
  const idx = {}
  chunks.forEach((c, i) => {
    for (const e of entityOfChunk(c.text)) (idx[e] ??= []).push(i)
  })
  // 语料自适应实体（2026-12-04 加）：高 IDF 重复词——人名/昵称/宠物名/物品名自动浮出。
  // 只在索引构建时跑一次，检索时 O(1) 查表，零模型调用。
  const generics = extractEntities(chunks).slice(0, 500)
  if (generics.length) {
    const entSet = new Set(generics.map((g) => g.name))
    for (let i = 0; i < chunks.length; i += 1) {
      const hits = new Set()
      for (const seg of entSegments(chunks[i].text)) {
        for (let len = 2; len <= 4; len++) {
          for (let s = 0; s + len <= seg.length; s++) {
            const w = seg.slice(s, s + len)
            if (entSet.has(w)) hits.add(w)
          }
        }
      }
      for (const w of hits) (idx[w] ??= []).push(i)
    }
  }
  return idx
}

/** 实体共现图（2026-12-05 加，借鉴 twinwake 2-hop companions）：
 *  同一块里同时出现的两个实体连无向边 + 计频次；只留共现 ≥2 的边，每节点 Top-5 邻居
 *  （防泛词变成连全图的超级节点）。零模型调用，图只有几 KB。 */
export function buildEntityGraph(chunks, entities) {
  const blockEnts = new Map()
  for (const [name, idxs] of Object.entries(entities || {})) {
    if (name.length < 2) continue
    for (const i of idxs) {
      let s = blockEnts.get(i)
      if (!s) { s = new Set(); blockEnts.set(i, s) }
      s.add(name)
    }
  }
  const pairCount = new Map()
  for (const set of blockEnts.values()) {
    if (set.size < 2) continue
    const arr = [...set]
    for (let a = 0; a < arr.length; a += 1) {
      for (let b = a + 1; b < arr.length; b += 1) {
        const x = arr[a] < arr[b] ? arr[a] : arr[b]
        const y = arr[a] < arr[b] ? arr[b] : arr[a]
        const k = x + '|' + y
        pairCount.set(k, (pairCount.get(k) || 0) + 1)
      }
    }
  }
  const graph = {}
  for (const [k, c] of pairCount) {
    if (c < 2) continue
    const [x, y] = k.split('|')
    ;(graph[x] ??= []).push([y, c])
    ;(graph[y] ??= []).push([x, c])
  }
  for (const k of Object.keys(graph)) graph[k] = graph[k].sort((a, b) => b[1] - a[1]).slice(0, 5)
  return graph
}

/** 实体共现跳（2026-12-05 加）：query 命中实体 A → 沿共现图找邻居 B（跳过 query 里已提的）→
 *  在「含 B 的块」里用原 query 的其余词重新打分取前 1~2 条。
 *  **不是**直接拿「含 B 的最新块」——那是上次实体召回 68 触发 0 命中的坑（补回来的全是无关闲聊）。 */
export function entityGraphHop(index, query, opts = {}) {
  const graph = (index && index.entityGraph) || {}
  const ents = Object.keys(graph)
  const q = String(query || '')
  const maxAdd = Math.max(0, Number(opts.maxAdd ?? 2))
  if (!maxAdd || !q || !ents.length) return []
  const hits = ents.filter((e) => e.length >= 2 && q.includes(e))
  if (!hits.length) return []
  const neigh = new Set()
  for (const a of hits) for (const [b] of (graph[a] || [])) if (b.length >= 2 && !q.includes(b)) neigh.add(b)
  if (!neigh.size) return []
  const qg = grams(q)
  const N = (index.chunks || []).length || 1
  const df = index.df || {}
  const idf = (g) => Math.max(0.01, Math.log((N + 1) / (1 + (df[g] ?? 0))))
  const scored = []
  const seen = new Set()
  for (const b of neigh) {
    const idxs = (index.entities && index.entities[b]) || []
    for (const i of idxs) {
      if (seen.has(i)) continue
      seen.add(i)
      const c = index.chunks[i]
      if (!c) continue
      if (opts.beforeDate && c.date && c.date > opts.beforeDate) continue
      if (opts.afterDate && c.date && c.date < opts.afterDate) continue
      const cg = grams(c.text + (c.carry ? ' ' + c.carry : ''))
      let s = 0
      for (const g of qg.keys()) if (cg.has(g)) s += idf(g)
      if (s > 0) scored.push({ c, s })
    }
  }
  scored.sort((a, b) => b.s - a.s)
  return scored.slice(0, maxAdd).map((x) => ({
    file: x.c.file, line: x.c.line, text: x.c.text, score: Math.round(x.s * 100) / 100,
    hits: 0, why: [], ...(x.c.date ? { date: x.c.date } : {}),
  }))
}

// ── 日期索引（2026-12-03 加，借鉴大佬框架第①层的时间索引）──
// 按 YYYY-MM-DD 组织块，query 里带日期时直接取那天的块，不靠词面/向量猜。
export function dateIndexOf(chunks) {
  const idx = {}
  chunks.forEach((c, i) => {
    if (c.date) (idx[c.date] ??= []).push(i)
  })
  return idx
}

/**
 * 对话记录进索引时只收最近几天（2026-11-11 试：当天 + 昨天）。
 * 原来默认 7 天且对话记录根本不进索引；改小是因为它跟日记一起混搜，
 * 收太多天会稀释检索。要改这个值，buildIndex / sourceFingerprint / loadOrBuild 三处必须一致
 * （都引用这个常量，别再写死 7）。
 */
export const CHAT_INDEX_DAYS = 2

/** 扫目录下所有 .md，按行切块（过滤标题/短行/分隔线）；对话记录按消息切块、只收最近 CHAT_INDEX_DAYS 天 */
export function buildIndex(dirs, recentChatDays = CHAT_INDEX_DAYS) {
  const chunks = []
  const perFile = {}
  // 来源标记（2026-11-12 加）：为将来「记忆库/日记分库」铺路，现在只做观测。
  // dirs[0] 是记忆库，dirs[1] 是日记（跟 index.js 的 searchDirs 顺序一致）。
  // 路径要归一化再比较：Windows 上 dirs 可能是正斜杠、文件路径是反斜杠，直接 startsWith 永远 false。
  const norm = (s) => String(s || '').replace(/\\/g, '/')
  const diaryDir = norm(dirs[1])
  forEachIndexableFile(dirs, recentChatDays, (p, meta) => {
    let text = ''
    try { text = readFileSync(p, 'utf8') } catch { return }
    let st
    try { st = statSync(p) } catch { return }
    const cs = chunksOfFile(p, text, meta.isChat, meta.fileDate)
    const source = meta.isChat ? 'chat' : (diaryDir && norm(p).startsWith(diaryDir) ? 'diary' : 'memory')
    for (const c of cs) c.source = source
    perFile[p] = { size: st.size, mtime: Math.round(st.mtimeMs), chunks: cs }
    chunks.push(...cs)
  })
  const ents = entityIndexOf(chunks)
  const byDate = dateIndexOf(chunks)
  return { builtAt: Date.now(), chunks, df: dfOfChunks(chunks), entities: ents, byDate, entityGraph: buildEntityGraph(chunks, ents), perFile }
}

/** 源文件指纹：只算「会被索引进来的文件」的路径+大小+mtime，跟 buildIndex 的过滤规则保持完全一致 */
export function sourceFingerprint(dirs, recentChatDays = CHAT_INDEX_DAYS) {
  const parts = []
  forEachIndexableFile(dirs, recentChatDays, (p) => {
    try {
      const st = statSync(p)
      parts.push(`${p}|${st.size}|${Math.round(st.mtimeMs)}`)
    } catch { /* 读不到就算了 */ }
  })
  parts.sort()
  return createHash('md5').update(parts.join('\n')).digest('hex').slice(0, 16)
}

/** 索引结构版本：改块结构（比如加 date 字段）就升一号，旧索引自动失效重建 */
export const INDEX_SCHEMA_VERSION = 8

/**
 * 加载索引。源文件没变直接复用；变了**按文件增量重建**（2026-11-11 改：原来任何文件一变就全量重建）。
 * 增量依据：索引里存的 perFile[p] = { size, mtime, chunks }，逐文件比对。
 * 文件删除时 perFile 里不再出现，chunks 自然合并掉；df 仍然全量重算（几千块，毫秒级）。
 */
export function loadOrBuild(dirs, indexPath, refreshMs = 10 * 60 * 1000) {
  const fp = sourceFingerprint(dirs)
  let old = null
  try {
    if (existsSync(indexPath)) old = JSON.parse(readFileSync(indexPath, 'utf8'))
  } catch { old = null }
  if (old && Array.isArray(old.chunks) && old.df
      && old.sourceFingerprint === fp
      && old.schemaVersion === INDEX_SCHEMA_VERSION) {
    return { index: old, rebuilt: false }
  }

  let index
  if (old && old.schemaVersion === INDEX_SCHEMA_VERSION && old.perFile) {
    const perFile = {}
    let changed = 0
    let reused = 0
    forEachIndexableFile(dirs, CHAT_INDEX_DAYS, (p, meta) => {
      let st
      try { st = statSync(p) } catch { return }
      const size = st.size
      const mtime = Math.round(st.mtimeMs)
      const prev = old.perFile[p]
      if (prev && prev.size === size && prev.mtime === mtime) {
        perFile[p] = prev
        reused += 1
        return
      }
      let text = ''
      try { text = readFileSync(p, 'utf8') } catch { return }
      const cs = chunksOfFile(p, text, meta.isChat, meta.fileDate)
      // 2026-11-13 修：增量重建也要标 source。原先只有全量 buildIndex 标（404-405），
      // 增量变更的块缺 source，状态卡把缺失当 memory，来源占比被算歪。
      const norm = (s) => String(s || '').replace(/\\/g, '/')
      const diaryDir = norm(dirs[1])
      const source = meta.isChat ? 'chat' : (diaryDir && norm(p).startsWith(diaryDir) ? 'diary' : 'memory')
      for (const c of cs) c.source = source
      perFile[p] = { size, mtime, chunks: cs }
      changed += 1
    })
    const chunks = []
    for (const p of Object.keys(perFile).sort()) chunks.push(...perFile[p].chunks)
    const ents = entityIndexOf(chunks)
    index = { builtAt: Date.now(), chunks, df: dfOfChunks(chunks), entities: ents, byDate: dateIndexOf(chunks), entityGraph: buildEntityGraph(chunks, ents), perFile, incremental: { reused, changed } }
  } else {
    index = buildIndex(dirs)
  }
  index.sourceFingerprint = fp
  index.schemaVersion = INDEX_SCHEMA_VERSION
  try {
    mkdirSync(dirname(indexPath), { recursive: true })
    // 迁移备份（2026-11-15，借鉴 Shiro migrate 的显式备份）：覆盖旧索引前先备份，
    // 保留最近 3 个；备份失败不影响建索引。
    if (existsSync(indexPath)) {
      try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        copyFileSync(indexPath, `${indexPath}.bak-${stamp}`)
        const dir = dirname(indexPath)
        const base = basename(indexPath)
        const baks = readdirSync(dir).filter((f) => f.startsWith(`${base}.bak-`)).sort()
        for (const f of baks.slice(0, Math.max(0, baks.length - 3))) {
          try { unlinkSync(join(dir, f)) } catch { /* ignore */ }
        }
      } catch { /* 备份失败不影响建索引 */ }
    }
    writeFileSync(indexPath, JSON.stringify(index), 'utf8')
  } catch { /* 写不进去也能用内存里的 */ }
  return { index, rebuilt: true }
}

/**
 * 时间窗口的**唯一实现**：词面路和向量路都必须从这里取候选。
 *
 * 为什么抽出来：以前两路各写一遍过滤，改了一路忘了另一路——
 * 向量直接把未来记忆捞回来、分数虚高，而且完全静默（工具照常返回、日志无异常）。
 * 现在两路共用这一个函数 + 单独给它写测试，就不再靠「记得两边都改」。
 *
 * @param {Array} chunks  全量块
 * @param {string|null} beforeDate  YYYY-MM-DD；不传 = 不过滤（考试时点）
 * @param {string|null} afterDate   日记遗忘线 YYYY-MM-DD；不传 = 不过滤。
 *   只对**日记块**生效——早于它算「忘了」，不进检索；记忆文件（关系片段等）不受影响
 */
export function eligibleChunks(chunks, beforeDate, afterDate) {
  const list = chunks || []
  if (!beforeDate && !afterDate) return list
  // 没日期的块不参与判断（不知道它是什么时候的）——保留
  return list.filter((c) => {
    if (!c.date) return true
    if (beforeDate && c.date > beforeDate) return false
    if (afterDate && c.date < afterDate && String(c.file).includes('日记')) return false
    return true
  })
}

/** 从一行原文里提取块首日期（YYYY-MM-DD）；没有返回 null。
 *  与 buildIndex 的行首正则**同一份实现**——两处各写一遍，迟早重演「改一路忘一路」。 */
export function lineDate(line) {
  const t = String(line ?? '').trim()
  const m = /^-\s*\*{0,2}(20\d\d-\d\d-\d\d)(?:\s+\d{2}:\d{2})?(?:\s*续)?\*{0,2}\s*·/.exec(t)
    || /^\|\s*(20\d\d-\d\d-\d\d)(?:\s+周[一二三四五六日天])?\s*\|/.exec(t)
  return m ? m[1] : null
}

/** 这一行够不够格当块 / 邻居行（与 buildIndex 的过滤条件同一份实现） */
export function isChunkLine(line) {
  const t = String(line ?? '').trim()
  if (t.length < 6) return false
  if (t.startsWith('#')) return false
  if (/^[-=*═─]{3,}$/.test(t)) return false
  if (t.startsWith('>')) return false
  if (t.includes('已被取代')) return false
  return true
}

/** 返回层的时间窗口判定：这一行能否出现在返回里。
 *  规则与 eligibleChunks 一致——**没日期的保留**（不知道它是什么时候的，不冤枉它）。 */
export function lineAllowed(line, beforeDate) {
  if (!beforeDate) return true
  const d = lineDate(line)
  return !d || d <= beforeDate
}

/** 面板旋钮的三层取值：面板 JSON > profile 配置 > 默认值，并且**夹回安全区间**。
 *  前端滑块能被绕过，服务端必须自己夹一遍——一个 1e9 的 contextLines 能把上下文撑爆。 */
export function clampTunables(saved, defaults) {
  const pick = (v, fallback, min, max) => {
    if (v === undefined || v === null || v === '') return fallback
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
  }
  const d = defaults || {}
  return {
    contextLines: pick(saved?.contextLines, Number(d.contextLines ?? 1), 0, 5),
    resultChars: pick(saved?.resultChars, Number(d.resultChars ?? 400), 80, 2000),
  }
}

/** 返回层补全：给命中结果补上完整原文与上下文。
 *  - `full`：原文件整行。索引里的 `text` 是入库时截到 300 的，长行尾部在入库阶段就没了；
 *    命中块带着 `file`/`line`，这里回原文件取回来。
 *  - `context`：命中行的前一行、后一行，**必须过时间窗口**（和 eligibleChunks 同一规则）。
 *
 *  只加字段、**不改 `text`**：mentionKey 以 `text` 为键，动了它历史「被用上 N 次」会全部对不上。
 *  这条链不参与打分，所以不影响排序，也不影响既有评测基准。
 */
export function enrichResults(results, beforeDate, opts = {}) {
  const maxFull = Number(opts.maxFull ?? 2000)
  const maxContext = Number(opts.maxContext ?? 400)
  const contextLines = Math.max(0, Number(opts.contextLines ?? 1)) // 0 = 不附上下文（省 token）
  const list = Array.isArray(results) ? results : []
  const fileLines = new Map()
  const linesOf = (file) => {
    if (fileLines.has(file)) return fileLines.get(file)
    let arr = null
    try { arr = readFileSync(file, 'utf8').split('\n') } catch { arr = null }
    fileLines.set(file, arr)
    return arr
  }
  for (const r of list) {
    const arr = linesOf(r.file)
    if (!arr) continue // 文件被删 / 读不到：静默回退（结果里仍有 text）
    const rawLine = arr[r.line - 1]
    if (typeof rawLine !== 'string' || !isChunkLine(rawLine)) continue // 行号越界或被改动：同样回退
    const full = rawLine.trim()
    if (full.length > String(r.text ?? '').length) r.full = full.slice(0, maxFull)
    const ctx = []
    for (let d = 1; d <= contextLines; d++) {
      for (const idx of [r.line - 1 - d, r.line - 1 + d]) {
        const nb = arr[idx]
        if (typeof nb !== 'string' || !isChunkLine(nb)) continue
        if (!lineAllowed(nb, beforeDate)) continue // 未来行不许从旁路漏回来
        ctx.push(nb.trim().slice(0, maxContext))
      }
    }
    if (ctx.length && !r.nearby) r.context = ctx
  }
  return list
}

// ── 相对日期旁注（2026-12-04 加，借鉴 twinwake dates.js）──
// 只在**渲染/装包时**把记忆原文里的无歧义相对词旁注成绝对日期（`昨天[2026-12-03]`），
// **绝不改写原始 .md**。三条护栏：①无锚点（条目记录日期）不换，绝不拿 mtime/今天硬凑；
// ②只换无歧义词（不碰裸「周X」——旧日记里裸周三可能是上周也可能是下周）；
// ③后面紧跟括号日期的不重复旁注（防套娃）。
const _REL_FIXED = [['大后天', 3], ['大前天', -3], ['后天', 2], ['明天', 1], ['今天', 0], ['昨天', -1], ['前天', -2]]
const _CN_DIGIT = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function _cnToInt(s) {
  const t = String(s || '')
  if (/^\d+$/.test(t)) return Number(t)
  if (t === '十') return 10
  const m = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(t)
  if (m) return (_CN_DIGIT[m[1]] || 1) * 10 + (_CN_DIGIT[m[2]] || 0)
  // 单个中文数字（如「三」）；「两三」「三五」这种模糊组合不换算（以前按位算成 23/35 天）
  if (t.length === 1 && _CN_DIGIT[t]) return _CN_DIGIT[t]
  return NaN
}
function _hasDateAnno(after) {
  return /^[\[（(]\s*\d{1,4}(-\d{1,2}){1,2}/.test(String(after || ''))
}
/** 纯 UTC 星期辅助（日期字符串 → 周X） */
const _WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
export function weekdayOf(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return ''
  return _WEEKDAYS[new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay()]
}

export function annotateRelativeDates(text, anchorDate) {
  const src = String(text || '')
  if (!src || !/^\d{4}-\d{2}-\d{2}$/.test(String(anchorDate || ''))) return src
  let out = src
  for (const [word, delta] of _REL_FIXED) {
    out = out.replace(new RegExp(word, 'g'), (m, offset) => (_hasDateAnno(out.slice(offset + m.length)) ? m : `${m}[${shiftDate(anchorDate, delta)} ${weekdayOf(shiftDate(anchorDate, delta))}]`))
  }
  const wd = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }
  const weekStart = (d) => {
    const [y, m, dd] = d.split('-').map(Number)
    const t = new Date(Date.UTC(y, m - 1, dd))
    return shiftDate(d, -((t.getUTCDay() + 6) % 7)) // 周一为本周起点
  }
  out = out.replace(/(上|本|这|下)(?:个)?(?:星期|礼拜|周)([一二三四五六日天])/g, (m, pre, x, offset) => {
    if (!wd[x] || _hasDateAnno(out.slice(offset + m.length))) return m
    const base = weekStart(anchorDate)
    const diff = pre === '上' ? -7 : pre === '下' ? 7 : 0
    return `${m}[${shiftDate(base, diff + wd[x] - 1)} ${weekdayOf(shiftDate(base, diff + wd[x] - 1))}]`
  })
  out = out.replace(/([0-9一二三四五六七八九十两]{1,3})\s*天(前|后)/g, (m, num, dir, offset) => {
    if (_hasDateAnno(out.slice(offset + m.length))) return m
    const n = _cnToInt(num)
    if (!Number.isFinite(n)) return m
    return `${m}[${shiftDate(anchorDate, dir === '前' ? -n : n)} ${weekdayOf(shiftDate(anchorDate, dir === '前' ? -n : n))}]`
  })
  return out
}

// ── 通用实体抽取（2026-12-04 加）：高 IDF 重复词 ──
// 零词典零模型：按标点 + 虚词把句子砍成纯实词片段，再取 2~4 字词；
// 筛「出现 ≥2 次 且 文档占比 ≤15%」，最后长词吞并短词（「小电磨」吞「电磨」）。
// 这样人名、昵称、宠物名、物品名、项目名会自己浮出来，不用硬写 NER 规则。
const ENT_STOP = new Set('的了是在我你他她它这那有就都也很还不没要会说来去把被给和跟吗呢吧啊呀哦嗯对好个些上下中间里外前后左右大小多少与或及但而所以就又再还只才刚已经正在得地过们您咋啥怎谁哪把成让到当被向从于为以之其此该每各某'.split(''))
function entSegments(text) {
  const out = []
  for (const part of String(text || '').split(/[^\u4e00-\u9fff]+/g)) {
    if (!part) continue
    let cur = ''
    for (const ch of part) {
      if (ENT_STOP.has(ch)) {
        if (cur.length >= 2) out.push(cur)
        cur = ''
      } else {
        cur += ch
      }
    }
    if (cur.length >= 2) out.push(cur)
  }
  return out
}
const ENT_GENERIC = new Set('今天 明天 昨天 前天 后天 现在 已经 时候 什么 怎么 知道 一个 一点 一样 一下 自己 大家 我们 你们 他们 她们 起来 出来 回来 过来 一起 一直 还是 就是 可以 没有 因为 所以 然后 但是 如果 虽然 这个 那个 这些 那些 东西 事情 感觉 觉得 意思 地方 晚上 早上 中午 下午 白天 半天 一会 以后 以前 之后 之前 真的 可能 应该 其实 反正 总是 而且 或者 不过 只是 不是 还要 不要 不能 不用 不会 这里 那里 这种 那种 有点 上面 下面 里面 外面 前面 后面 左边 右边 中间 附近 旁边 两个 三个 几个 第一 第二 最后 开始 结束 记着 看看 听着 看到 想到 想着 回头 慢慢 反倒 估计 清楚 一块 两天 三点 五点 七点 九点 人家 时候'.split(/\s+/))
export function extractEntities(chunks, opts = {}) {
  const minCount = Math.max(2, Number(opts.minCount ?? 2))
  const maxDocRatio = Number(opts.maxDocRatio ?? 0.05)
  const list = Array.isArray(chunks) ? chunks : []
  const N = list.length || 1
  const counts = new Map()
  const docOf = new Map()
  list.forEach((c, i) => {
    const seen = new Set()
    for (const seg of entSegments(c.text)) {
      for (let len = 2; len <= 4; len++) {
        for (let s = 0; s + len <= seg.length; s++) {
          const w = seg.slice(s, s + len)
          counts.set(w, (counts.get(w) || 0) + 1)
          if (!seen.has(w)) {
            seen.add(w)
            let set = docOf.get(w)
            if (!set) { set = new Set(); docOf.set(w, set) }
            set.add(i)
          }
        }
      }
    }
  })
  const cands = []
  for (const [name, count] of counts) {
    if (count < minCount) continue
    if (ENT_GENERIC.has(name)) continue
    const df = docOf.get(name)?.size || 0
    if (df / N > maxDocRatio) continue
    cands.push({ name, count, df })
  }
  // 短杀长（2026-12-05 加）：长词 AB 若包含一个更高频的真词 A（count(AB) < 0.5×count(A)），
  // 说明 AB 只是真词 A 粘上了路过字——丢掉假长词（治「汤团今」「天窗口」「窗口人」）
  const pure = []
  for (const c of cands) {
    let fake = false
    for (let len = 2; len < c.name.length && !fake; len++) {
      for (let s = 0; s + len <= c.name.length; s++) {
        const sub = c.name.slice(s, s + len)
        const subCount = counts.get(sub) || 0
        if (subCount > 0 && c.count < 0.5 * subCount) { fake = true; break }
      }
    }
    if (!fake) pure.push(c)
  }
  // 长词吞并短词：只吞「短词是长词后缀/中缀」的情况；短词是长词**前缀**时不吞
  // （「小电磨」吞「电磨」；但「小赵今天」不能吞「小赵」——那是真名+时间词拼接）
  pure.sort((a, b) => b.name.length - a.name.length || b.count - a.count)
  const kept = []
  for (const c of pure) {
    const swallowed = kept.some((k) => {
      if (!k.name.includes(c.name)) return false
      if (k.name.startsWith(c.name)) return false
      return k.count >= c.count * 0.8
    })
    if (swallowed) continue
    kept.push(c)
  }
  return kept.sort((a, b) => b.count - a.count)
}

/** 命中词居中截窗（2026-12-04 加）：长文本不从头硬截——命中词落在 40%~100% 区间，
 *  避免「答案在第 450 字、却被 slice(0, 400) 直接砍没」。没有命中词时退回从头截。 */
export function clipAroundHit(text, keywords, maxChars) {
  const src = String(text || '')
  const cap = Math.max(40, Number(maxChars) || 400)
  if (src.length <= cap) return src
  const words = (Array.isArray(keywords) ? keywords : []).filter((w) => typeof w === 'string' && w.length >= 2)
  let hit = -1
  for (const w of words) {
    const i = src.indexOf(w)
    if (i >= 0 && (hit < 0 || i < hit)) hit = i
  }
  if (hit < 0) return safeSlice(src, 0, cap) + '…'
  const before = Math.floor(cap * 0.4)
  let start = Math.max(0, hit - before)
  let end = Math.min(src.length, start + cap)
  if (end - start < cap) start = Math.max(0, end - cap)
  const head = start > 0 ? '…' : ''
  const tail = end < src.length ? '…' : ''
  return head + safeSlice(src, start, end) + tail
}

/** 邻近轮展开（2026-12-05 加）：隐式指代题的证据常在命中块前/后一轮——
 *  对命中块在**同文件**内取 line±span 的兄弟块追加（独立追加，不占 top 名额）。
 *  2026-12-05 实测（200 题）：交付 any +4.5pp / 交付 all +8.3pp。 */
// ── 改口补捞 / EntityStateChain（2026-12-05 加，借鉴 #3 溟月的心）──
// 治「之前说 X、后来改成 Y」：对 query 里最稀有的词，只补「在它之后、显式含变更词的最晚一条」。
// 与「实体出现的最新块」不同——后者多半是闲聊；这里只认变更词，零噪音。纯代码、零模型、零成本。
const CHANGE_RE = /改成|改到|改回|换了|推迟|取消|提前|推后|之前说错|记错了|别再提|翻篇|不算数|作废|不做了|现在改/
export function entityStateChain(index, query, results, opts = {}) {
  const maxAdd = Math.max(0, Number(opts.maxAdd ?? 2))
  const list = Array.isArray(results) ? results : []
  if (!list.length) return []
  const qg = grams(query)
  const df = opts.df || {}
  const N = Number(opts.N || 0) || (index?.chunks?.length || 1)
  const idf = (g) => Math.log((N + 1) / ((df[g] || 0) + 1))
  const anchors = [...qg.keys()].filter((g) => g.length >= 2).sort((a, b) => idf(b) - idf(a)).slice(0, 2)
  if (!anchors.length) return []
  const out = []
  for (const a of anchors) {
    let best = null
    for (const c of index.chunks || []) {
      const tx = String(c.text || '')
      if (!c.date || !tx.includes(a)) continue
      if (opts.beforeDate && c.date > opts.beforeDate) continue
      if (opts.afterDate && c.date < opts.afterDate) continue
      if (opts.maxTurn != null && c.turnNo != null && c.turnNo > opts.maxTurn) continue
      if (!CHANGE_RE.test(tx)) continue
      if (!best || c.date > best.date || (c.date === best.date && c.line > best.line)) best = c
    }
    if (!best) continue
    if (out.some((r) => r.file === best.file && r.line === best.line)) continue
    out.push({ file: best.file, line: best.line, text: best.text, score: 0, hits: 0, why: [], date: best.date, _stateChain: true })
    if (out.length >= maxAdd) break
  }
  return out
}

/** 旧状态后移（2026-12-06 加，防雷版）：非历史查询时 _latest 排前、_superseded 排后（稳定排序）；
 *  历史查询（以前/当时/原来/旧/之前/曾经/过去/那时/从前）保持原序——翻旧账时顺序本身就是线索。 */
export function demoteSuperseded(results, query = '') {
  const list = Array.isArray(results) ? results : []
  if (list.length <= 1) return list
  if (/以前|当时|原来|旧|之前|曾经|过去|那时|从前/.test(String(query))) return list
  const rank = (r) => (r._latest ? 0 : r._superseded ? 2 : 1)
  return list.map((r, i) => ({ r, i })).sort((a, b) => rank(a.r) - rank(b.r) || a.i - b.i).map((x) => x.r)
}

/** 保守型尾部剪枝（2026-12-06 加，按防雷版）：
 *  - 前 minKeep 条永不剪；_latest/_stateChain 永不剪
 *  - 只剪「词面弱命中（hits<2）+ 向量明显掉崖（_vec < min(minRelevance, v1-0.20)）」的尾巴
 *  - 纯词面模式才用「_rrf < top1×0.25」兜底
 *  必须放在辅助通道（二跳/实体/日期/邻近）追加之前调用——那些块 score=0，放后面会误杀。 */
export function pruneTail(results, opts = {}) {
  const list = Array.isArray(results) ? results : []
  const minKeep = Math.max(1, Number(opts.minKeep ?? 4))
  if (list.length <= minKeep) return list
  const v1 = opts.v1 != null ? Number(opts.v1) : NaN
  const minRel = Number(opts.minRelevance ?? 0.5)
  const top1 = Math.max(...list.map((r) => Number(r._rrf ?? 0)), 0)
  const out = []
  for (let i = 0; i < list.length; i += 1) {
    const r = list[i]
    if (i < minKeep) { out.push(r); continue }
    if (r._latest || r._stateChain) { out.push(r); continue }
    if (!(Number(r._rrf ?? 0) > 0)) { out.push(r); continue } // 辅助通道/实体块不剪
    const hits = Number(r.hits ?? 0)
    let cut = false
    if (r._vec != null && Number.isFinite(v1)) {
      cut = hits < 2 && Number(r._vec) < Math.min(minRel, v1 - 0.20)
    } else if (top1 > 0) {
      cut = Number(r._rrf ?? 0) < top1 * 0.25
    }
    if (!cut) out.push(r)
  }
  return out
}

export function expandNearby(index, results, opts = {}) {
  const span = Math.max(1, Number(opts.span ?? 2))
  const maxSource = Math.max(1, Number(opts.maxSource ?? 5))
  const maxAdd = Math.max(0, Number(opts.maxAdd ?? 8))
  const beforeDate = opts.beforeDate || null
  const afterDate = opts.afterDate || null
  const list = Array.isArray(results) ? results : []
  const perFile = (index && index.perFile) || {}
  const seen = new Set(list.map((r) => `${r.file}:${r.line}`))
  const out = []
  for (const r of list.slice(0, maxSource)) {
    const fc = (perFile[r.file] && perFile[r.file].chunks) || []
    if (!fc.length) continue
    let pos = -1
    for (let i = 0; i < fc.length; i += 1) if (fc[i].line === r.line) { pos = i; break }
    if (pos < 0) continue
    for (let d = -span; d <= span; d += 1) {
      if (!d) continue
      const c = fc[pos + d]
      if (!c) continue
      // 时间窗口护栏：截止日期/遗忘线不能从邻近展开漏回来
      if (beforeDate && c.date && c.date > beforeDate) continue
      if (afterDate && c.date && c.date < afterDate) continue
      const k = `${c.file}:${c.line}`
      if (seen.has(k)) continue
      seen.add(k)
      const item = { file: c.file, line: c.line, text: c.text, score: 0, hits: 0, why: [], nearby: true }
      if (c.date) item.date = c.date
      out.push(item)
      if (out.length >= maxAdd) return out
    }
  }
  return out
}

/** 把命中结果拼成给模型看的文本行——**模型实际看到的是这里，不是 results 结构**。
 *  用 `full`（整行）而不是入库时截断的 `text`；上下文跟在后面。
 *  以前这里还有一次 `slice(0, 80)`：只往结构里加 full、不动这里，改动在真实对话里等于没发生。 */
export function formatResultLines(results, timesOf = () => 0, opts = {}) {
  const maxChars = Number(opts.maxChars ?? 400)
  return (Array.isArray(results) ? results : []).map((r, i) => {
    const raw = String(r.full ?? r.text ?? '')
    // 命中词居中截窗：长文本不从头硬截（答案可能在后半段）；短文本原样返回
    const clipped = clipAroundHit(raw, r.why, maxChars)
    // 相对日期旁注：有记录日期（锚点）才换，渲染期替换，不动原文
    const body = r.date ? annotateRelativeDates(clipped, r.date) : clipped
    const more = r.context?.length ? `\n    上下文：${r.context.join('\n    上下文：')}` : ''
    const used = typeof timesOf === 'function' ? timesOf(r) : 0
    // 对话记录进索引后和日记同名（都是 2026-11-10.md），label 不加前缀就分不清谁是谁
    const label = (String(r.file).includes('对话记录') ? '对话/' : '') + basename(r.file)
    // 来源分级（2026-12-01）：speaker 有值就标在最前面，让模型一眼看到「谁说的」
    const sp = r.speaker ? `〔说话:${r.speaker}〕` : ''
    // 生命周期·新旧（2026-12-03）：同主题旧条目由 markTopicFreshness 标的 history
    const hist = r._latest ? '〔最新状态〕' : r._superseded ? '〔旧记录·后续有更新〕' : (r.history ? '〔历史·可能过时〕' : '')
    // 未来到期行动态补剩余天数（2026-12-08 加）：仅未来且非历史/已取代时标，过去绝对不标
    let dueTag = ''
    const dm = /〔(?:到期|槽:到期):(\d{4}-\d{2}-\d{2})〕/.exec(raw)
    if (dm && !r.history && !r._superseded) {
      const today0 = String(opts.today || localDateStr())
      const diffDays = Math.round((Date.parse(dm[1] + 'T00:00:00Z') - Date.parse(today0 + 'T00:00:00Z')) / 86400000)
      if (diffDays === 0) dueTag = '〔今天到期〕'
      else if (diffDays === 1) dueTag = '〔明天到期〕'
      else if (diffDays > 1) dueTag = `〔还有 ${diffDays} 天到期〕`
    }
    return `${i + 1}. [${label}:${r.line}] ${sp}${hist}${dueTag}${body}（${r.score}${r.from?.length ? '，' + r.from.join('+') : ''}，被用上 ${used} 次）${more}`
  })
}

/** 检索：IDF 加权打分（稀有词更值钱），钩子块加权。返回 top 条
 *  opts.boostDate：查询里解析出的日期（YYYY-MM-DD），命中的块**只加排序分**，不改原始分
 *  opts.dateBoost：加分幅度（默认 0.1 = 排序分 ×1.1；±1 天给一半）
 *  opts.beforeDate：时间窗口（YYYY-MM-DD）——只搜「日期不晚于它」的块（走 eligibleChunks）。
 *     不传 = 不过滤（默认行为不变）。没日期的块**不参与判断**（不知道它是什么时候的）。
 *  opts.afterDate：日记的「遗忘线」（YYYY-MM-DD）——早于它的**日记块**跳过（记忆文件不受影响）。
 *     不传 = 不过滤。
 */
// ── BM25F 虚拟字段（2026-12-08 加，Gate 1）：查询期解析 + WeakMap 缓存，零 Schema 改动 ──
// 严禁修改 chunk.text / chunkKey / INDEX_SCHEMA_VERSION：只读 text/carry/date，向量缓存 100% 复用。
const FIELDS_CACHE = new WeakMap()
const RE_META = /〔[^〕]*〕/g
function extractFields(chunk) {
  if (FIELDS_CACHE.has(chunk)) return FIELDS_CACHE.get(chunk)
  const text = String(chunk.text || '')
  const carry = String(chunk.carry || '')
  const heads = [carry]
  let m
  const slotRe = /〔槽:([^〕]+)〕/g
  while ((m = slotRe.exec(text))) heads.push(m[1])
  const factRe = /〔事实:([^〕]+)〕/g
  while ((m = factRe.exec(text))) heads.push(m[1])
  const hookRe = /〔钩子[:：]([^〕]+)〕/g
  while ((m = hookRe.exec(text))) heads.push(m[1])
  const titleM = /^(?:-\s*)?\*\*(\d{4}-\d{2}-\d{2})\s*·\s*([^*]+)\*\*/.exec(text)
  if (titleM) heads.push(titleM[2])
  const head = heads.filter(Boolean).join(' ')
  const speakers = []
  const spRe = /〔说话:([^〕]+)〕/g
  while ((m = spRe.exec(text))) speakers.push(m[1])
  const ents = entityOfChunk(text)
  const anchor = [String(chunk.date || ''), ...ents, ...speakers].filter(Boolean).join(' ')
  const body = text.replace(RE_META, ' ')
  const f = { head, anchor, body }
  FIELDS_CACHE.set(chunk, f)
  return f
}
export function searchMemory(index, query, top = 5, opts = {}) {
  const boostDate = opts.boostDate || null
  const dateBoost = Number(opts.dateBoost ?? 0.1)
  const beforeDate = opts.beforeDate || null
  const afterDate = opts.afterDate || null
  const qg = grams(query)
  const qkeys = [...qg.keys()]
  if (qkeys.length === 0) return []
  const N = (index.chunks || []).length || 1
  const df = index.df || {}
  // 下限 0.01：记忆库只有 1 个块时 log(2/2)=0，会导致任何查询都返回空——
  // 而「刚装完只写一条记忆试试」正好撞这个。给个下限，单块库也能搜出来。
  const idf = (g) => Math.max(0.01, Math.log((N + 1) / (1 + (df[g] ?? 0))))
  const isSingle = (g) => /^[\u4e00-\u9fff]$/.test(g)
  // BM25 参数（2026-11-12 加）：K1 控词频饱和，B 控长度归一化（0.75 是通行值）。
  // 改这里之前先想清楚：长块（日记）原来会因 bigram 多而虚高，这段就是治它的。
  const K1 = 1.2
  const B = 0.75
  // 数字门控参数（2026-12-04 参数化以便标定；默认同 twinwake：0.9 权重、≥6 位算长数字）
  const numGate = opts.numGate !== false
  const numWeight = Number(opts.numWeight ?? 0.9)
  const numLong = Number(opts.numLong ?? 6)
  const list = eligibleChunks(index.chunks, beforeDate, afterDate)
  const bm25f = opts.bm25f !== false
  if (!bm25f) {
    // ── 真·旧版单字段 BM25（2026-12-08 修：opts.bm25f=false 必须真回旧版，不是只关 hookBonus）──
    const oldAvgLen = list.reduce((s, c) => s + String(c.text).length, 0) / (list.length || 1) || 1
    const oldScored = []
    for (const c of list) {
      const cg = grams(c.text + (c.carry ? ' ' + c.carry : ''))
      const lenNorm = 1 - B + B * (String(c.text).length / oldAvgLen)
      let hit = 0
      let score = 0
      let nonNumHit = false
      const why = []
      for (const k of qkeys) {
        if (/^\d+$/.test(k)) continue
        const tf = cg.get(k) || 0
        if (!tf) continue
        if (isSingle(k)) { score += idf(k) * 0.25; continue }
        hit += 1
        nonNumHit = true
        const part = idf(k) * ((tf * (K1 + 1)) / (tf + K1 * lenNorm))
        score += part
        why.push([k, part])
      }
      for (const k of qkeys) {
        if (!/^\d+$/.test(k)) continue
        const tf = cg.get(k) || 0
        if (!tf) continue
        if (numGate && !nonNumHit && k.length < numLong) continue
        hit += 1
        const part = (numGate ? numWeight : 1) * idf(k) * ((tf * (K1 + 1)) / (tf + K1 * lenNorm))
        score += part
        why.push([k, part])
      }
      if (score <= 0) continue
      const hookBonus = c.text.includes('〔钩子') ? 0.3 : 0
      const finalScore = Math.round((score + hookBonus) * 100) / 100
      let rank = finalScore
      if (boostDate && c.date) {
        const days = Math.abs(Date.parse(c.date) - Date.parse(boostDate)) / 86400000
        if (days === 0) rank = finalScore * (1 + dateBoost)
        else if (days <= 1) rank = finalScore * (1 + dateBoost / 2)
      }
      const item = {
        file: c.file, line: c.line, text: c.text, score: finalScore, _rank: rank, hits: hit,
        why: why.sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]),
      }
      if (c.date) item.date = c.date
      oldScored.push(item)
    }
    oldScored.sort((a, b) => b._rank - a._rank)
    const oldOut = oldScored.slice(0, top)
    for (const x of oldOut) delete x._rank
    return oldOut
  }
  // BM25F 字段参数（2026-12-08）：head/anchor/body 权重与 b 值（规范 Stage 1）
  const W_HEAD = 2.2, B_HEAD = 0.40
  const W_ANCHOR = 1.8, B_ANCHOR = 0.30
  const W_BODY = 1.0, B_BODY = 0.75
  // 非空文档均值（坑 1：空 head 不进分母，下限 1）
  let sumHead = 0, nHead = 0, sumAnchor = 0, nAnchor = 0, sumBody = 0, nBody = 0
  for (const c of list) {
    const f = extractFields(c)
    if (f.head.length > 0) { sumHead += f.head.length; nHead += 1 }
    if (f.anchor.length > 0) { sumAnchor += f.anchor.length; nAnchor += 1 }
    sumBody += f.body.length; nBody += 1
  }
  const avgdlHead = Math.max(1, sumHead / (nHead || 1))
  const avgdlAnchor = Math.max(1, sumAnchor / (nAnchor || 1))
  const avgdlBody = Math.max(1, sumBody / (nBody || 1))
  const avgLen = avgdlBody // 兼容旧字段
  const scored = []
  for (const c of list) {
    const f = extractFields(c)
    const cgHead = grams(f.head)
    const cgAnchor = grams(f.anchor)
    const cgBody = grams(f.body)
    const normHead = 1 - B_HEAD + B_HEAD * (f.head.length / avgdlHead)
    const normAnchor = 1 - B_ANCHOR + B_ANCHOR * (f.anchor.length / avgdlAnchor)
    const normBody = 1 - B_BODY + B_BODY * (f.body.length / avgdlBody)
    // 坑 2：tf=0 的字段贡献 0（除以 norm 前已按字段 tf 判空）
    const tfStar = (k) => {
      const h = cgHead.get(k) || 0
      const a = cgAnchor.get(k) || 0
      const b = cgBody.get(k) || 0
      return (h ? W_HEAD * (h / normHead) : 0) + (a ? W_ANCHOR * (a / normAnchor) : 0) + (b ? W_BODY * (b / normBody) : 0)
    }
    const bm25fPart = (k) => {
      const tf = tfStar(k)
      if (!(tf > 0)) return 0
      return idf(k) * ((tf * (K1 + 1)) / (tf + K1))
    }
    let hit = 0
    let score = 0
    let nonNumHit = false
    const why = []
    // 第一遍：非数字词（单字兜底 + BM25F）
    for (const k of qkeys) {
      if (/^\d+$/.test(k)) continue
      if (cgHead.get(k) === undefined && cgAnchor.get(k) === undefined && cgBody.get(k) === undefined) continue
      if (isSingle(k)) { score += idf(k) * 0.25; continue } // 单字兜底保留
      hit += 1
      nonNumHit = true
      const part = bm25fPart(k)
      score += part
      why.push([k, part])
    }
    // 第二遍：数字词（numGate 保留，BM25F 打分）
    for (const k of qkeys) {
      if (!/^\d+$/.test(k)) continue
      if (cgHead.get(k) === undefined && cgAnchor.get(k) === undefined && cgBody.get(k) === undefined) continue
      if (numGate && !nonNumHit && k.length < numLong) continue
      hit += 1
      const part = (numGate ? numWeight : 1) * bm25fPart(k)
      score += part
      why.push([k, part])
    }
    if (score <= 0) continue
    // 钩子词已由 head 的 2.2 权重自然体现：bm25f 开时关掉旧常数 hookBonus
    const hookBonus = bm25f ? 0 : (c.text.includes('〔钩子') ? 0.3 : 0)
    const finalScore = Math.round((score + hookBonus) * 100) / 100
    // 日期软加分：只影响排序（_rank），score 保持原样——原始分不掺日期权重
    let rank = finalScore
    if (boostDate && c.date) {
      const days = Math.abs(Date.parse(c.date) - Date.parse(boostDate)) / 86400000
      if (days === 0) rank = finalScore * (1 + dateBoost)
      else if (days <= 1) rank = finalScore * (1 + dateBoost / 2)
    }
    const item = {
      file: c.file,
      line: c.line,
      text: c.text,
      score: finalScore,
      _rank: rank,
      hits: hit,
      why: why.sort((a, b) => b[1] - a[1]).slice(0, 3).map((x) => x[0]),
    }
    if (c.date) item.date = c.date // 没日期就不加这个键：带 undefined 的键会让工具的 JSON 校验失败
    scored.push(item)
  }
  scored.sort((a, b) => b._rank - a._rank)
  const out = scored.slice(0, top)
  for (const x of out) delete x._rank
  return out
}

/** 状态感知的返回规则（2026-11-13）：事实行的〔状态:〕决定如何解释/呈现。
 * - 现在时查询（现在/目前/今天）：已取代的事实与关联原文不作为现行答案，移到末尾并标「历史·已取代」；
 * - 历史查询（以前/当时/旧）：保留，标「历史·已取代」；
 * - 已处理：保留，标「已处理」；
 * - 合并：事实行与它的〔来源:〕原文只占一个返回位（原文内容 + 事实状态），不靠文本相等去重。
 * 不删索引、不跳过已取代——保留回看历史的能力。 */
export function applyFactPolicy(results, opts = {}) {
  const query = String(opts.query || '')
  const facts = opts.facts || []
  if (!Array.isArray(results) || !results.length || !facts.length) return results
  const base = (p) => String(p || '').split(/[\\/]/).pop()
  const nowQ = /现在|目前|当前|如今|眼下|今天|这会儿|最近/.test(query)
  const pastQ = /以前|当时|原来|旧|之前|曾经|过去|那时|从前/.test(query)
  const bySrc = new Map()
  for (const f of facts) {
    const m = /^([^:]+):(\d+)$/.exec(String(f.src || ''))
    if (m) bySrc.set(`${m[1]}:${m[2]}`, f)
  }
  const isFactRow = (r) => /〔事实:/.test(String(r.text || ''))
  const fields = (r) => {
    const t = String(r.text || '')
    return {
      status: (/〔状态:([^〕]+)〕/.exec(t) || [])[1] || '',
      precision: (/〔时间精度:([^〕]+)〕/.exec(t) || [])[1] || '',
      src: (/〔来源:([^〕]+)〕/.exec(t) || [])[1] || '',
    }
  }
  // 先建「位置 → 结果」索引：事实行可能排在来源原文前面，必须两遍才能合并
  const byLoc = new Map()
  for (const r of results) if (!isFactRow(r)) byLoc.set(`${base(r.file)}:${r.line}`, r)
  const merged = new Set()
  const out = []
  for (const r of results) {
    if (isFactRow(r)) {
      const f = fields(r)
      const partner = byLoc.get(f.src)
      if (partner && !merged.has(partner)) {
        merged.add(partner)
        partner.status = f.status
        partner.precision = f.precision
        if (/已取代/.test(f.status)) partner.history = true
        if (/已处理/.test(f.status)) partner.processed = true
        continue
      }
      r.status = f.status
      r.precision = f.precision
      if (/已取代/.test(f.status)) r.history = true
      if (/已处理/.test(f.status)) r.processed = true
      if (nowQ && !pastQ && r.history) r.historyNow = true
      out.push(r)
      continue
    }
    const f = bySrc.get(`${base(r.file)}:${r.line}`)
    if (f) {
      r.status = f.status
      r.precision = f.precision
      if (/已取代/.test(f.status)) {
        r.history = true
        if (nowQ && !pastQ) r.historyNow = true
      }
      if (/已处理/.test(f.status)) r.processed = true
    }
    out.push(r)
  }
  if (nowQ && !pastQ) out.sort((a, b) => (a.historyNow ? 1 : 0) - (b.historyNow ? 1 : 0))
  return out
}

/** 生命周期·新旧标注（2026-12-03 加，借鉴大佬框架第④层）：
 *  同主题（共享 ≥2 个内容 bigram）的多条命中，按日期降序把旧的标 `history`——
 *  模型看结果时一眼知道哪条最新、哪条可能过时（治「改口/后来变了」类的旧状态抢答）。
 *  只加标记、**不动 text**（mentionKey 以 text 为键；也绝不删索引）。 */
export function markTopicFreshness(results) {
  const list = (Array.isArray(results) ? results : []).filter((r) => r && r.text && r.date)
  if (list.length < 2) return results
  const gramsOf = new Map()
  for (const r of list) gramsOf.set(r, grams(String(r.full ?? r.text)))
  const parent = new Map()
  for (const r of list) parent.set(r, r)
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) }
    return x
  }
  const sameTopic = (a, b) => {
    const ga = gramsOf.get(a), gb = gramsOf.get(b)
    let shared = 0
    for (const g of ga.keys()) {
      if (g.length >= 2 && gb.has(g)) { shared += 1; if (shared >= 2) return true }
    }
    return false
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (sameTopic(list[i], list[j])) {
        const a = find(list[i]), b = find(list[j])
        if (a !== b) parent.set(a, b)
      }
    }
  }
  const groups = new Map()
  for (const r of list) {
    const root = find(r)
    if (!groups.has(root)) groups.set(root, [])
    groups.get(root).push(r)
  }
  let gid = 0
  for (const g of groups.values()) {
    if (g.length < 2) continue
    g.sort((a, b) => String(b.date).localeCompare(String(a.date)) || (Number(b.line || 0) - Number(a.line || 0)))
    const newest = g[0]
    // 只认「较新条目」的变更词：旧条目里的"换了/改成"不触发成对标记（防误标正常回忆）
    const hasChange = CHANGE_RE.test(String(newest.full ?? newest.text)) || !!newest._stateChain
    if (!hasChange) continue
    for (const r of g) {
      if (r === newest) r._latest = true
      else r._superseded = true
    }
  }
  return results
}

/** MMR 去冗余（2026-12-04 加，借鉴 twinwake diversify.js）：
 *  选结果时按「相关度 − 与已选结果最大相似度」排序，防同话题重复碎片霸占 Top-K
 *  （多证据题的死法：同一件事的 3~4 条相似碎片把第二条证据挤出预算）。
 *  纯本地 bigram Jaccard，零模型调用；lambda 越大越偏相关（默认 0.75）。 */
export function mmrSelect(results, topN, opts = {}) {
  const limit = Math.max(0, Number(topN ?? (results && results.length) ?? 0))
  const lambda = Math.min(1, Math.max(0, Number(opts.lambda ?? 0.75)))
  const simFloor = Math.min(1, Math.max(0, Number(opts.simFloor ?? 0.8)))
  const list = Array.isArray(results) ? results.filter((r) => r && r.text) : []
  if (!list.length || limit <= 0) return []
  if (list.length === 1 || limit >= list.length) return list.slice(0, limit)
  const bagOf = new Map()
  for (const r of list) bagOf.set(r, grams(String(r.text || '')))
  const jac = (a, b) => {
    if (!a.size || !b.size) return 0
    const [small, large] = a.size <= b.size ? [a, b] : [b, a]
    let inter = 0
    for (const t of small.keys()) if (large.has(t)) inter += 1
    return inter / (a.size + b.size - inter)
  }
  const maxScore = Math.max(1e-9, ...list.map((r) => Number(r._rrf ?? r.score) || 0))
  const selected = []
  const remaining = list.slice()
  while (selected.length < limit && remaining.length) {
    let best = null
    let bestVal = -Infinity
    for (const r of remaining) {
      const g = bagOf.get(r)
      // 只在「几乎重复」时惩罚（sim > simFloor）；同话题的不同证据轮相似度通常 0.5~0.7，不误伤
      let red = 0
      for (const s of selected) {
        const sim = jac(g, bagOf.get(s))
        if (sim > simFloor && sim > red) red = sim
      }
      const val = lambda * ((Number(r._rrf ?? r.score) || 0) / maxScore) - (1 - lambda) * red
      if (val > bestVal) { bestVal = val; best = r }
    }
    if (!best) break
    selected.push(best)
    remaining.splice(remaining.indexOf(best), 1)
  }
  return selected
}

/** 挤占治理（2026-12-04 加，先验排查结论）：同一天/同会话的块最多占 cap 条，
 *  超额**降级排到队尾**（前面凑不够 topN 时顺位补回，不浪费名额）。
 *  为什么按日期分组、不按实体：MMR 教训——不同日期的互补证据/改口链不能被当冗余杀掉；
 *  按「同一天连聊十几轮」限 2 条，既能拦霸榜，又不误伤跨天证据。 */
export function capByGroup(results, topN, opts = {}) {
  const limit = Math.max(0, Number(topN ?? (results && results.length) ?? 0))
  const cap = Math.max(1, Number(opts.cap ?? 2))
  const list = (Array.isArray(results) ? results : []).filter((r) => r && r.text)
  if (!list.length || limit <= 0) return []
  if (list.length <= limit) return list // 不够 topN，没挤占可治
  const counts = new Map()
  const picked = []
  const overflow = []
  for (const r of list) {
    const key = String(r.date || '') || `n:${r.file}:${r.line}` // 无日期块各自独立，不共享配额
    const c = counts.get(key) || 0
    if (c < cap) {
      counts.set(key, c + 1)
      picked.push(r)
    } else {
      overflow.push(r)
    }
  }
  const out = picked.slice(0, limit)
  let i = 0
  while (out.length < limit && i < overflow.length) out.push(overflow[i++])
  return out
}

/** RRF 融合：词面排名 + 向量排名，1/(k+rank) 相加后重排（保留原 score 用于显示） */
export function rrfMerge(wordResults, vecResults, top = 5, k = 60, opts = {}) {
  // 时间衰减（2026-12-02 加）：高强度日常对话里，最近的事天然比半年前重要。
  // 只对有 date 的块生效（没日期的不惩罚）；半衰期默认 0 = 关闭（保持旧行为），
  // 由调用方传 opts.halfLifeDays（建议 30）和 opts.today（YYYY-MM-DD）。
  const halfLife = Number(opts.halfLifeDays ?? 0)
  const todayMs = opts.today ? Date.parse(opts.today) : Date.now()
  const decay = (d) => {
    if (!halfLife || !d) return 1
    const days = (todayMs - Date.parse(d)) / 86400000
    if (!Number.isFinite(days) || days <= 0) return 1
    return Math.max(0.3, Math.pow(0.5, days / halfLife)) // 底线 0.3：老记忆降权但不沉底
  }
  const map = new Map()
  const keyOf = (r) => `${r.file}:${r.line}`
  const add = (r, rank, tag) => {
    const key = keyOf(r)
    const cur = map.get(key) || { r, rrf: 0, from: [] }
    cur.rrf += 1 / (k + rank + 1)
    if (!cur.from.includes(tag)) cur.from.push(tag)
    map.set(key, cur)
  }
  wordResults.forEach((r, i) => add(r, i, 'word'))
  vecResults.forEach((r, i) => add(r, i, 'vec'))
  // IDF 覆盖加权（2026-12-04 加，借鉴 twinwake）：
  // 融合分是 RRF（1/(60+rank)，量纲 ~0.016~0.033），覆盖率是 0~1——
  // **直接相加会吞掉 RRF**，所以用乘性 rrf*(1+alpha*cov)；alpha 默认 0.3，0 = 关闭。
  const query = String(opts.query || '')
  const alpha = Math.max(0, Number(opts.alpha ?? 0.3))
  const qdf = opts.df || {}
  const qN = Number(opts.N || 1)
  const qIdf = []
  let qIdfTotal = 0
  if (alpha > 0 && query) {
    for (const g of grams(query).keys()) {
      if (g.length < 2 || /^\d+$/.test(g)) continue
      const w = Math.max(0.01, Math.log((qN + 1) / (1 + (qdf[g] ?? 0))))
      qIdf.push([g, w])
      qIdfTotal += w
    }
  }
  const coverage = (text) => {
    if (!qIdfTotal) return 0
    let hit = 0
    const t = String(text || '')
    for (let i = 0; i < qIdf.length; i += 1) if (t.includes(qIdf[i][0])) hit += qIdf[i][1]
    return hit / qIdfTotal
  }
  return [...map.values()]
    .sort((a, b) => (b.rrf * (1 + alpha * coverage(b.r.text)) * decay(b.r.date)) - (a.rrf * (1 + alpha * coverage(a.r.text)) * decay(a.r.date)))
    .slice(0, top)
    .map((x) => ({ ...x.r, _rrf: x.rrf, from: x.from }))
}

/** 二跳检索（2026-12-03 按需补证据）：
 *  - 只从一跳 Top-2 里抽 IDF 最高的 1~2 个词补查，**不拿整句重搜**（防噪声爆炸）
 *  - 优先「时间晚于一跳最新命中」的块（专治改口：旧记录说打算，新记录说改了）
 *  - 独立小配额（maxAdd），不挤一跳结果；**触发判断由调用方做**（index.js）
 */
export function secondHop(index, firstResults, opts = {}) {
  const maxAdd = Math.max(0, Number(opts.maxAdd ?? 2))
  const got = (firstResults || []).filter((r) => r && r.file && r.text)
  if (!got.length || !maxAdd) return []
  const N = (index.chunks || []).length || 1
  const df = index.df || {}
  const idf = (g) => Math.max(0.01, Math.log((N + 1) / (1 + (df[g] ?? 0))))
  // 1) 从一跳 Top-2 抽 IDF 最高的 1~2 个词（≥2 字的 bigram/实体词才要）
  const cand = new Map()
  for (const r of got.slice(0, 2)) {
    for (const g of grams(r.text).keys()) {
      if (g.length < 2) continue
      cand.set(g, Math.max(cand.get(g) || 0, idf(g)))
    }
  }
  // 只取「出现在 ≥2 个块」且含汉字的词——df=1 的词多半只在一跳块自己身上，补不到别处
  const rare = [...cand.entries()]
    .filter(([g]) => /[\u4e00-\u9fff]/.test(g) && (df[g] ?? 0) >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([g]) => g)
  if (!rare.length) return []
  // 2) 稀有词补查（词面；遵守时间窗口——截止日期/遗忘线都要过）
  const res2 = searchMemory(index, rare.join(' '), 10, { beforeDate: opts.beforeDate, afterDate: opts.afterDate })
  const seen = new Set(got.map((r) => `${r.file}:${r.line}`))
  const dates = got.map((r) => r.date).filter(Boolean).sort()
  const latest = dates.length ? dates[dates.length - 1] : null
  // 3) 后向跳优先：只要「日期晚于一跳最新命中」的更新
  const newer = latest ? res2.filter((r) => r.date && r.date > latest && !seen.has(`${r.file}:${r.line}`)) : []
  const out = []
  for (const r of [...newer, ...res2]) {
    if (out.length >= maxAdd) break
    const k = `${r.file}:${r.line}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ ...r })
  }
  return out
}

/** 实体召回（2026-12-03 加）：query 里出现索引里的实体名时，直接取该实体的行。
 *  - 只匹配高辨识度实体（索引时已过滤泛词），**不做模糊匹配**——宁可漏，不乱并
 *  - 同实体多行按日期降序（最新优先），最多 max 条；独立小配额，不挤一跳
 */
export function entityFetch(index, query, opts = {}) {
  const ents = (index && index.entities) || {}
  const max = Math.max(0, Number(opts.max ?? 2))
  const q = String(query || '')
  if (!max || !q) return []
  const seen = new Set()
  const hits = []
  for (const [ent, idxs] of Object.entries(ents)) {
    if (!q.includes(ent)) continue
    for (const i of idxs) {
      if (seen.has(i)) continue
      const c = index.chunks[i]
      if (!c) continue
      if (opts.beforeDate && c.date && c.date > opts.beforeDate) continue
      if (opts.afterDate && c.date && c.date < opts.afterDate) continue
      seen.add(i)
      hits.push({ file: c.file, line: c.line, text: c.text, score: 0, hits: 0, why: [ent], date: c.date })
    }
  }
  hits.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
  return hits.slice(0, max)
}

/** 日期直达检索（2026-12-03 加）：query 里解析出日期时，直接取那一天的块（独立小配额）。
 *  同日块多时：先按来源（记忆 > 日记）、再按与 query 的词面重叠排——
 *  「11月8日」优先给当天的重要记忆条目，而不是日记开头。只认解析出的那一天，找不到就空。 */
export function dateFetch(index, date, query = '', opts = {}) {
  const byDate = (index && index.byDate) || {}
  const max = Math.max(0, Number(opts.max ?? 2))
  const ids = byDate[String(date || '')] || []
  if (!max || !ids.length) return []
  const qg = grams(query)
  const scored = []
  for (const i of ids) {
    const c = index.chunks[i]
    if (!c) continue
    if (opts.beforeDate && c.date && c.date > opts.beforeDate) continue
    if (opts.afterDate && c.date && c.date < opts.afterDate) continue
    let overlap = 0
    if (qg.size) {
      const cg = grams(c.text + (c.carry ? ' ' + c.carry : ''))
      for (const g of qg.keys()) if (cg.has(g)) overlap += 1
    }
    scored.push({ c, overlap, prio: c.source === 'memory' ? 1 : 0 })
  }
  scored.sort((a, b) => (b.prio - a.prio) || (b.overlap - a.overlap))
  return scored.slice(0, max).map((x) => ({
    file: x.c.file, line: x.c.line, text: x.c.text, score: 0, hits: 0, why: ['日期'], date: x.c.date,
  }))
}
