// dsh-memory-keeper / export-chat.js — 每日对话自动导出（2026-12-05 加）
// 替代「靠规则自觉跑 export-convo.js」：插件每天第一次构建状态卡时，
// 检查 <ws>/对话记录/YYYY-MM/YYYY-MM-DD.md 是否存在，不存在就导出（幂等，失败静默）。
// 只读会话日志、只写对话记录目录；不碰记忆库。
import { existsSync, mkdirSync, readdirSync, writeFileSync, copyFileSync, unlinkSync, rmdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { decodeSessionFile } from './recall.js'

const TZ = 'Asia/Shanghai'
const dayOf = (ms) => new Date(ms).toLocaleDateString('sv-SE', { timeZone: TZ })
const hhmm = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { timeZone: TZ, hour12: false, hour: '2-digit', minute: '2-digit' })

function textOf(rec) {
  const d = rec.data || {}
  const c = d.content
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n')
  if (typeof d.text === 'string') return d.text
  if (d.message && Array.isArray(d.message.content)) return d.message.content.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n')
  return ''
}
function isRealUser(rec) {
  const kind = (rec.data && rec.data.source && rec.data.source.kind) || ''
  return kind === 'user' || kind === 'aurabot'
}
const norm = (s) => String(s || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** 把对话记录目录搬到新位置（2026-12-05 加，**移动**语义）：
 *  安全护栏：
 *  - 源/目标是同一目录（Windows 大小写/斜杠差异也算同一目录）→ 什么都不做（防 `sp`/`dp` 是同一文件时把自己删光）
 *  - 源/目标互为父子目录 → 拒绝（防无限套娃）
 *  - 同名文件：先比 mtime——目标版本不旧则删旧副本；源更新则覆盖并删源（不再盲删）
 *  返回 { copied, removed, skipped? }。 */
export function copyDirTree(src, dst) {
  const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const srcN = normPath(src)
  const dstN = normPath(dst)
  if (srcN === dstN) return { copied: 0, removed: 0, skipped: 'same' }
  if (dstN.startsWith(srcN + '/') || srcN.startsWith(dstN + '/')) return { copied: 0, removed: 0, skipped: 'nested' }
  let copied = 0
  let removed = 0
  let failed = 0
  const walk = (s, d, depth) => {
    if (depth > 8) return
    let ents = []
    try { ents = readdirSync(s, { withFileTypes: true }) } catch { return }
    try { mkdirSync(d, { recursive: true }) } catch { failed += 1; return }
    for (const ent of ents) {
      const sp = join(s, ent.name)
      const dp = join(d, ent.name)
      if (ent.isDirectory()) { walk(sp, dp, depth + 1); continue }
      if (!ent.name.endsWith('.md')) continue
      if (existsSync(dp)) {
        // 同名文件：比 mtime 决定留谁（不再盲删源）
        try {
          const sa = statSync(sp)
          const sb = statSync(dp)
          if (sb.mtimeMs >= sa.mtimeMs) {
            unlinkSync(sp) // 目标版本不旧 → 删旧副本
            removed += 1
          } else {
            copyFileSync(sp, dp) // 源更新 → 覆盖并删源
            copied += 1
            unlinkSync(sp)
            removed += 1
          }
        } catch { failed += 1 }
        continue
      }
      try {
        copyFileSync(sp, dp)
        copied += 1
        try { unlinkSync(sp); removed += 1 } catch { /* 复制成功但删源失败：数据在两侧，不丢 */ }
      } catch { failed += 1 }
    }
  }
  walk(src, dst, 0)
  // 清掉空的源目录（只删空目录，绝不删还有文件的目录）
  const prune = (dir, depth) => {
    if (depth > 8 || !existsSync(dir)) return
    let ents = []
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) if (ent.isDirectory()) prune(join(dir, ent.name), depth + 1)
    try { if (readdirSync(dir).length === 0) rmdirSync(dir) } catch { /* 非空/占用：保留 */ }
  }
  prune(src, 0)
  return { copied, removed, failed }
}

/**
 * 扫描 ~/.dsh/sessions/ 下的所有工作区（2026-12-06 加，给面板「对话记录」Tab 用）。
 * 性能护栏：每个工作区目录只解压 mtimeMs 最新的 1 个会话文件读 session 首行 cwd，不全量解压。
 * @param {string} [sessionsRoot]
 * @returns {{cwd:string, slug:string, sessions:number, lastActive:number}[]}
 */
export function scanWorkspaces(sessionsRoot = join(homedir(), '.dsh', 'sessions')) {
  let dirs = []
  try { dirs = readdirSync(sessionsRoot, { withFileTypes: true }) } catch { return [] }
  const byNorm = new Map() // norm(cwd) -> item（同一工作区多个编码目录合并）
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const wsDir = join(sessionsRoot, d.name)
    let subs = []
    try { subs = readdirSync(wsDir, { withFileTypes: true }) } catch { continue }
    // DSH 结构：<工作区编码>/session-xxxx/session.v4.jsonl.zstd——要进 session-* 子目录
    const sessions = []
    for (const s of subs) {
      if (!s.isDirectory()) continue
      const sdir = join(wsDir, s.name)
      let files = []
      try { files = readdirSync(sdir) } catch { continue }
      for (const f of files) {
        if (!f.endsWith('.jsonl.zstd') && !f.endsWith('.jsonl')) continue
        const fp = join(sdir, f)
        try { const st = statSync(fp); sessions.push({ file: fp, mtimeMs: st.mtimeMs }) } catch { /* ignore */ }
      }
    }
    if (!sessions.length) continue
    sessions.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const newest = sessions[0]
    let cwd = ''
    try {
      const records = decodeSessionFile(newest.file)
      const head = records.find((r) => r && r.type === 'session')
      cwd = head && head.cwd ? String(head.cwd) : ''
    } catch { /* 解不出就跳过这个工作区 */ }
    if (!cwd) continue
    const normCwd = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const prev = byNorm.get(normCwd)
    if (prev) {
      prev.sessions += sessions.length
      if (newest.mtimeMs > prev.lastActive) prev.lastActive = newest.mtimeMs
      continue
    }
    const base = String(cwd).replace(/\\/g, '/').split('/').filter(Boolean).pop() || 'workspace'
    const slug = base.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 40).toLowerCase() || 'workspace'
    byNorm.set(normCwd, { cwd, slug, sessions: sessions.length, lastActive: newest.mtimeMs })
  }
  const out = [...byNorm.values()]
  out.sort((a, b) => b.lastActive - a.lastActive)
  return out
}

/**
 * 导出某一天的对话到 <ws>/对话记录/YYYY-MM/YYYY-MM-DD.md。
 * @param {{ws:string, day:string, sessionsRoot?:string, wsList?:string[]}} o
 * @returns {{ok:boolean, skipped?:boolean, path?:string, kb?:number, sessions?:number, reason?:string}}
 */
export function exportChatDay(o = {}) {
  const ws = String(o.ws || '')
  const target = String(o.day || '').slice(0, 10)
  if (!ws || !/^\d{4}-\d{2}-\d{2}$/.test(target)) return { ok: false, reason: 'bad args' }
  const sessionsRoot = o.sessionsRoot || join(homedir(), '.dsh', 'sessions')
  const outRoot = String(o.outRoot || '').trim() || join(ws, '对话记录')
  // 分工作区导出（2026-12-06 加）：每个 cwd 写 <outRoot>/<工作区名>/YYYY-MM/YYYY-MM-DD.md，不混在一个文件
  // wsList 缺省 = 不筛（导出所有工作区的会话——用户自己的对话都属同一记忆）；配了才只导指定工作区
  const allow = Array.isArray(o.wsList) && o.wsList.length ? o.wsList.map(norm) : null
  let entries = []
  try { entries = readdirSync(sessionsRoot, { withFileTypes: true }) } catch { return { ok: false, reason: 'sessions unreadable' } }
  const byWs = new Map() // cwd -> [{ session, msgs }]
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const dir = join(sessionsRoot, e.name)
    let subs = []
    try { subs = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const s of subs) {
      if (!s.isDirectory() || !s.name.startsWith('session-')) continue
      const zf = join(dir, s.name, 'session.v4.jsonl.zstd')
      const pf = join(dir, s.name, 'session.v4.jsonl')
      const file = existsSync(zf) ? zf : (existsSync(pf) ? pf : null)
      if (!file) continue
      // 性能剪枝（2026-12-05）：文件最后写入早于目标日 0 点 → 不可能含当天消息，跳过
      try {
        const dayStart = new Date(target + 'T00:00:00+08:00').getTime()
        if (statSync(file).mtimeMs < dayStart) continue
      } catch { continue }
      let recs
      try { recs = decodeSessionFile(file) } catch { continue }
      const head = recs.find((r) => r && r.type === 'session')
      if (!head || (allow && !allow.includes(norm(head.cwd)))) continue
      const msgs = []
      for (const r of recs) {
        if (!r || !r.time) continue
        if (dayOf(r.time) !== target) continue
        if (r.type === 'user/message' && isRealUser(r)) {
          const t = textOf(r).trim()
          if (t && !t.startsWith('【系统提醒')) msgs.push({ time: r.time, who: '用户', text: t })
        } else if (r.type === 'assistant/message') {
          const t = textOf(r).trim()
          if (t) msgs.push({ time: r.time, who: '我', text: t })
        }
      }
      if (!msgs.length) continue
      const cwd = head.cwd
      if (!byWs.has(norm(cwd))) byWs.set(norm(cwd), { cwd, sessions: [] })
      byWs.get(norm(cwd)).sessions.push({ session: s.name, msgs })
    }
  }
  if (byWs.size === 0) return { ok: true, skipped: true, reason: 'no messages' }
  // 每个工作区一个文件：<outRoot>/<工作区名>/YYYY-MM/YYYY-MM-DD.md
  const files = []
  let total = 0
  const usedSlugs = new Set()
  const slugOf = (cwd) => {
    let base = norm(cwd).split('/').filter(Boolean).pop() || 'workspace'
    base = base.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 40) || 'workspace'
    let s = base
    let i = 2
    while (usedSlugs.has(s)) { s = `${base}_${i}`; i += 1 }
    usedSlugs.add(s)
    return s
  }
  for (const [, { cwd, sessions }] of byWs) {
    const slug = slugOf(cwd)
    const wsOutDir = join(outRoot, slug, target.slice(0, 7))
    const wsOutFile = join(wsOutDir, target + '.md')
    if (existsSync(wsOutFile) && !o.force) { files.push({ path: wsOutFile, skipped: true }); continue }
    const lines = [`# ${target} 的对话（工作区：${cwd}）`, '', '> 原始对话，只存不读。要查细节时用 memory_search / grep 搜这里。', '']
    for (const s of sessions) {
      total += 1
      lines.push(`### ${s.session}`, '')
      for (const m of s.msgs) {
        const text = m.text.replace(/\n{3,}/g, '\n\n').trim()
        lines.push(`**${hhmm(m.time)} [${m.who}]**`, '', text, '')
      }
    }
    try {
      mkdirSync(wsOutDir, { recursive: true })
      writeFileSync(wsOutFile, lines.join('\n'), 'utf8')
    } catch (e) {
      return { ok: false, reason: 'write failed: ' + (e?.message || e) }
    }
    const kb = Math.round((Buffer.byteLength(lines.join('\n'), 'utf8') / 1024) * 10) / 10
    files.push({ path: wsOutFile, kb, sessions: sessions.length })
  }
  const written = files.filter((f) => !f.skipped)
  if (!written.length) return { ok: true, skipped: true, reason: 'all exist', files }
  return { ok: true, path: written[0].path, paths: written.map((f) => f.path), kb: written.reduce((s, f) => s + (f.kb || 0), 0), sessions: total, files }
}
