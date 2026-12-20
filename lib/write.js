// dsh-memory-keeper / write.js — memory_save 的纯写入逻辑（2026-12-07 加）
// 只负责把三类强结构条目焊进固定格式 + 原地覆写 / 旧状态覆盖 / 幂等；不改检索与状态卡。
// 纯 node fs，零 DSH 依赖，方便单测。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const SLOT_START = '- 〔槽:'
const FACT_RE = /〔事实:([^〕]+)〕/
const STATUS_RE = /〔状态:([^〕]+)〕/
const SUPERSEDED_RE = /〔状态:已取代〕/
const IMP_RE = /〔重要度 \d+〕/

const clean = (s) => String(s ?? '').replace(/[〔〕\r\n]/g, ' ').replace(/\s+/g, ' ').trim()
const escRe = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const stamp = (d) => {
  if (d && DATE_RE.test(String(d))) return String(d)
  const n = new Date()
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`
}
function readLines(file) {
  try { return existsSync(file) ? readFileSync(file, 'utf8').split('\n') : [] } catch { return [] }
}
function writeLines(file, lines) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, lines.join('\n'), 'utf8')
    return true
  } catch {
    return false
  }
}
// 精确键位匹配（2026-12-07 修）：只认「- 〔槽:<subkind>:<key>〕」或到期「- 〔槽:到期:DATE〕<key>：」，
// 不再用 includes(key)——否则 key='插件' 会误伤正文含「插件」的「作息」槽。
function matchSlotKey(line, subkind, key) {
  const t = String(line || '').trim()
  if (!t.startsWith(SLOT_START) || !key) return false
  if (subkind === '到期') return new RegExp('^- 〔槽:到期:\\d{4}-\\d{2}-\\d{2}〕' + escRe(key) + '：').test(t)
  return new RegExp('^- 〔槽:' + escRe(subkind) + ':' + escRe(key) + '〕').test(t)
}
// 行内纯正文（去日期前缀与〔…〕字段），用于幂等精确比对
function bodyOf(line) {
  return String(line || '')
    .replace(/^- \*\*\d{4}-\d{2}-\d{2}\*\* · /, '')
    .replace(/^- 〔槽:[^〕]+〕/, '')
    .replace(/〔[^〕]*〕/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 写槽位（结构化记忆：偏好/勿提/进行中/到期）；同 key 原地覆写（返回 replaced 0/1）。
 * @param {string} file 槽位文件绝对路径
 * @param {{key:string, text:string, subkind?:'偏好'|'勿提'|'进行中'|'到期', due?:string, action?:'set'|'delete'}} o
 */
export function writeSlot(file, o = {}) {
  const subkind = ['偏好', '勿提', '进行中', '到期'].includes(o.subkind) ? o.subkind : '偏好'
  const key = clean(o.key)
  const text = clean(o.text)
  const due = DATE_RE.test(String(o.due || '')) ? String(o.due) : ''
  if (o.action === 'delete') {
    if (!key) return { ok: false, reason: 'delete 需要 key' }
    const lines = readLines(file)
    // 防呆（2026-12-07）：没显式传 subkind 时按 4 类键位全匹配（否则缺省「偏好」会删不中「进行中/勿提」）
    const subkinds = ['偏好', '勿提', '进行中', '到期']
    const hit = (l) => (o.subkind ? matchSlotKey(l, subkind, key) : subkinds.some((sk) => matchSlotKey(l, sk, key)))
    const kept = lines.filter((l) => !hit(l))
    if (!writeLines(file, kept)) return { ok: false, reason: '写入失败' }
    return { ok: true, deleted: lines.length - kept.length, file }
  }
  if (!text) return { ok: false, reason: 'text 为空' }
  if (subkind !== '到期' && !key) return { ok: false, reason: 'slot 需要 key' }
  if (subkind === '到期') {
    if (o.due && !DATE_RE.test(String(o.due))) return { ok: false, reason: 'due 须为 YYYY-MM-DD' }
    if (!due) return { ok: false, reason: '到期槽需要 due（YYYY-MM-DD）' }
  }
  const line = subkind === '到期'
    ? `- 〔槽:到期:${due}〕${key ? key + '：' : ''}${text}`
    : `- 〔槽:${subkind}:${key}〕${text}`
  const lines = readLines(file)
  if (lines.some((l) => l.trim() === line)) return { ok: true, skipped: true, replaced: 0, file, line }
  // 原地覆写：只认精确键位（找不到才追加）
  const matchIdx = lines.findIndex((l) => matchSlotKey(l, subkind, key))
  if (matchIdx >= 0) lines[matchIdx] = line
  else lines.push(line)
  if (!writeLines(file, lines)) return { ok: false, reason: '写入失败' }
  return { ok: true, replaced: matchIdx >= 0 ? 1 : 0, file, line }
}

/**
 * 写事实行（带〔事实:ID〕〔说话:〕〔状态:〕〔到期:〕〔时间精度:〕）；replaces 会把旧行标〔状态:已取代〕。
 * @param {string} file 事实行文件绝对路径
 * @param {{text:string, date?:string, speaker?:'用户'|'AI'|'共同', precision?:'精确'|'约略'|'待确认', due?:string, replaces?:string}} o
 */
export function writeFact(file, o = {}) {
  const date = stamp(o.date)
  const text = clean(o.text)
  if (!text) return { ok: false, reason: 'text 为空' }
  if (o.due && !DATE_RE.test(String(o.due))) return { ok: false, reason: 'due 须为 YYYY-MM-DD' }
  const speaker = ['用户', 'AI', '共同'].includes(o.speaker) ? o.speaker : '用户'
  const precision = ['精确', '约略', '待确认'].includes(o.precision) ? o.precision : '精确'
  const due = DATE_RE.test(String(o.due || '')) ? String(o.due) : ''
  const lines = readLines(file)
  // 幂等：同日期 + 正文精确相等（不再用子串 include，防「机械键盘」误判「机械键盘青轴」）
  if (lines.some((l) => l.includes(`**${date}**`) && FACT_RE.test(l) && bodyOf(l) === text)) {
    return { ok: true, skipped: true, replaced: 0, file }
  }
  // 唯一 ID：FYYMMDD-NN（当天最大 +1）
  const prefix = 'F' + date.replace(/-/g, '').slice(2) + '-'
  let max = 0
  const idRe = new RegExp('〔事实:' + prefix + '(\\d{2,})〕')
  for (const l of lines) {
    const m = idRe.exec(l)
    if (m) max = Math.max(max, Number(m[1]))
  }
  const id = prefix + String(max + 1).padStart(2, '0')
  // 旧状态覆盖：replaces 可以是「F261207-01」或旧行关键词；已取代的行不再重复计数
  let replaced = 0
  if (o.replaces) {
    const needle = clean(o.replaces)
    const isId = /^F\d{6}-\d{2,}$/.test(needle)
    if (needle) {
      for (let i = 0; i < lines.length; i += 1) {
        const fm = FACT_RE.exec(lines[i])
        if (!fm) continue
        if (SUPERSEDED_RE.test(lines[i])) continue
        const hit = isId ? fm[1] === needle : lines[i].includes(needle)
        if (!hit) continue
        const brief = String(text).replace(/[〔〕\r\n]/g, ' ').replace(/\s+/g, ' ').trim()
        const briefShort = Array.from(brief).length > 40 ? Array.from(brief).slice(0, 40).join('') + '…' : brief
        const sup = '〔状态:已取代〕' + (briefShort ? `〔已改为:${briefShort}〕` : '')
        lines[i] = STATUS_RE.test(lines[i])
          ? lines[i].replace(STATUS_RE, sup)
          : lines[i] + sup
        replaced += 1
      }
    }
  }
  const line = `- **${date}** · ${text} 〔事实:${id}〕〔说话:${speaker}〕〔状态:现行〕${due ? `〔到期:${due}〕` : ''}〔时间精度:${precision}〕`
  lines.push(line)
  if (!writeLines(file, lines)) return { ok: false, reason: '写入失败' }
  return { ok: true, id, replaced, file, line }
}

/**
 * 写重要记忆（关系片段）；同正文精确相等则幂等跳过。
 * @param {string} file 重要记忆文件绝对路径
 * @param {{text:string, date?:string, importance?:number, who?:string}} o
 */
export function writeImportant(file, o = {}) {
  const date = stamp(o.date)
  const text = clean(o.text)
  if (!text) return { ok: false, reason: 'text 为空' }
  const rawImp = Number(o.importance ?? 70)
  const imp = Number.isFinite(rawImp) ? Math.max(0, Math.min(100, Math.round(rawImp))) : 70
  const who = clean(o.who)
  const lines = readLines(file)
  if (lines.some((l) => IMP_RE.test(l) && bodyOf(l) === text)) return { ok: true, skipped: true, replaced: 0, file }
  const line = `- **${date}** · ${text} 〔重要度 ${imp}〕${who ? `〔${who}〕` : ''}`
  lines.push(line)
  if (!writeLines(file, lines)) return { ok: false, reason: '写入失败' }
  return { ok: true, replaced: 0, file, line }
}
