// memory-keeper / warn.js — 轻量 WARN 去重（2026-12-09 加，C-2）
// 同类持续故障只告警一次，恢复成功后 clearWarn 允许复报。
// 只输出结构化安全字段（operation / file 基名 / errorType / errorCode），
// 严禁记忆正文、查询词、API Key、敏感目录前缀——文件一律只传 basename。
const warned = new Set()

/** 从异常里提取稳定错误码（优先 code / errno，兜底从 message 认常见类型）。 */
export function errorCodeOf(e) {
  if (!e) return 'UNKNOWN'
  const c = e.code ?? e.errno
  if (c != null && String(c).trim()) return String(c)
  const m = String(e.message || e)
  if (/ENOENT|not exist|no such file/i.test(m)) return 'ENOENT'
  if (/EACCES|EPERM|access denied|permission denied/i.test(m)) return 'EACCES'
  if (/SQLITE/i.test(m)) return 'SQLITE'
  if (/JSON|Unexpected token|parse/i.test(m)) return 'PARSE'
  if (/timeout|timed out/i.test(m)) return 'TIMEOUT'
  if (/certificate|TLS|SSL/i.test(m)) return 'TLS'
  return 'UNKNOWN'
}

/** 错误归类（只给 /api/state 用，绝不带原文/路径/Key）。 */
export function errorTypeOf(e) {
  if (!e) return 'none'
  const m = String(e.message || e)
  if (/ENOENT|not exist|no such file/i.test(m)) return 'missing'
  if (/EACCES|EPERM|access denied|permission denied/i.test(m)) return 'permission'
  if (/timeout|timed out/i.test(m)) return 'timeout'
  if (/certificate|TLS|SSL|https/i.test(m)) return 'network'
  if (/JSON|parse/i.test(m)) return 'parse'
  return 'unknown'
}

const safe = (v, max = 60) => String(v ?? '').replace(/[\r\n]/g, ' ').slice(0, max)

/** 结构化 WARN：sig 去重（operation|file|errorCode），同类只报一次；log(level, msg) 由调用方注入。 */
export function warnOnce(sig, payload, log = () => {}) {
  const key = safe(sig, 160)
  if (warned.has(key)) return false
  warned.add(key)
  const p = payload || {}
  const msg = `[${safe(p.operation || '?', 32)}] file=${safe(p.file || '-', 40)} errorType=${safe(p.errorType || '-', 24)} errorCode=${safe(p.errorCode || '-', 24)}`
  try { log('WARN', msg) } catch { /* 日志失败不影响主流程 */ }
  return true
}

/** 恢复成功后清除签名（允许下次再报）。 */
export function clearWarn(sig) {
  warned.delete(safe(sig, 160))
}

/** 只清除匹配该前缀的签名（恢复某类操作时用，不误清其他无关告警）。返回清除条数。 */
export function clearWarnPrefix(prefix) {
  const p = safe(prefix, 160)
  if (!p) return 0
  let n = 0
  for (const k of [...warned]) {
    if (k.startsWith(p)) { warned.delete(k); n += 1 }
  }
  return n
}

/** 测试用：清空全部签名。 */
export function resetWarn() {
  warned.clear()
}
