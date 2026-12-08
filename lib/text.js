// memory-keeper / text.js — 纯文本工具（零依赖、零 import）
// 2026-12-08 从 search.js 拆出：search.js / recall.js / index.js 统一单向从这里引入，
// 消除 recall.js ↔ search.js 的 ESM 循环依赖。

/** UTF-16 代理对安全截断（2026-12-08 加）：普通中英文与原 .slice 字节一致，只在 emoji 代理对边界微调 */
export function safeSlice(str, start, end) {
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

const SENT_RE = /[。！？!?；;\n]/
const LEAD_JUNK_RE = /[\s，,。！？!?；;：:、]/

/** 句末判定（2026-12-08 加）：中文标点直接算；英文「.」只在后跟空白/结尾、且前一位不是数字时算，
 *  避免把 v0.9.4 / lib/search.js / 3.14 当成句界切断。 */
export function isSentEnd(src, i) {
  const s = String(src || '')
  const ch = s[i]
  if (ch === undefined) return false
  if (SENT_RE.test(ch)) return true
  if (ch !== '.') return false
  const prev = i > 0 ? s[i - 1] : ''
  if (/\d/.test(prev)) return false
  const next = s[i + 1]
  if (next === undefined) return true
  return /\s/.test(next)
}

/** 整句截窗（2026-12-08 加，v1.0.0 分级装包用）：
 *  - src 不超 cap 原样返回；
 *  - 命中词（>=2 字）居中、前留 40% 预算；无命中词从头截；
 *  - 起点吸附：start > 0 时向后最多 40 字吸附到句界之后（不越过命中词），
 *    并跳过开头残留的孤立空白/标点，防出现「…。」残片；
 *  - 结尾整句收口：end < src.length 时优先向后最多 40 字找句末；
 *    找不到则向前退最多 60 字（保留至少 60% 预算）到最近标点收口；
 *  - 全程走 safeSlice 防 emoji 代理对切坏；按需加首尾「…」。 */
export function clipSentenceSafe(text, keywords, maxChars) {
  const src = String(text || '')
  const cap = Math.max(40, Number(maxChars) || 400)
  if (src.length <= cap) return src
  const words = (Array.isArray(keywords) ? keywords : []).filter((w) => typeof w === 'string' && w.length >= 2)
  let hit = -1
  for (const w of words) {
    const i = src.indexOf(w)
    if (i >= 0 && (hit < 0 || i < hit)) hit = i
  }
  const before = Math.floor(cap * 0.4)
  let start = hit < 0 ? 0 : Math.max(0, hit - before)
  let end = Math.min(src.length, start + cap)
  if (end - start < cap) start = Math.max(0, end - cap)

  // 起点吸附：向后最多 40 字找句界之后（不能越过命中词，否则把答案切了）
  if (start > 0) {
    const limit = Math.min(src.length, start + 40)
    let p = -1
    for (let i = start; i < limit; i += 1) {
      if (isSentEnd(src, i)) { p = i; break }
    }
    if (p >= 0 && (hit < 0 || p + 1 <= hit)) {
      start = p + 1
      end = Math.min(src.length, start + cap)
    }
  }
  // 跳过开头残留的孤立空白/标点
  while (start < end && LEAD_JUNK_RE.test(src[start])) start += 1

  // 结尾整句收口
  if (end < src.length) {
    const limit = Math.min(src.length, end + 40)
    let p = -1
    for (let i = end; i < limit; i += 1) {
      if (isSentEnd(src, i)) { p = i; break }
    }
    if (p >= 0) {
      end = p + 1
    } else {
      // 向前退最多 60 字，保留至少 60% 预算
      const floor = Math.min(end, start + Math.floor(cap * 0.6))
      const backLimit = Math.max(floor, end - 60)
      let q = -1
      for (let i = end - 1; i >= backLimit; i -= 1) {
        if (isSentEnd(src, i)) { q = i; break }
      }
      if (q >= 0) end = q + 1
    }
  }
  const head = start > 0 ? '…' : ''
  const tail = end < src.length ? '…' : ''
  return head + safeSlice(src, start, end) + tail
}
