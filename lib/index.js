// dsh-memory-keeper — 长期记忆守门员
//
// 1) 会话开始时通过 system prompt 注入「记忆状态卡」：日记 / memory 体积 / 日程 / 手札 / 半衰期候选
// 2) memory_check 工具：随时查同一份状态
// 3) persona_edit 工具：自主修改人设或规则——先备份到 memory/_backups/ 再写，变更记日志
//
// 设计原则：状态卡是「便利贴」，不是「任务清单」——只报事实和轻提示，不命令；
// 人设修改一律经 persona_edit，保证每次都能回档。

import { appendFileSync, existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, basename, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DAY, localDate, buildStatus, markNotified, parseFacts, resolvePersonaFile, backupAndWrite,
  scanNotes, scanStale, oldestRelation, iamSnapshot, listRelations, loadRelationsAll,
} from './state.js'
import { loadOrBuild, searchMemory, eligibleChunks, readChatChunks, readChatDay, readChatDayFromLog, resolveQueryDate, shiftDate, loadMentions, saveMentions, mentionKey, markSeen, rrfMerge, enrichResults, formatResultLines, clampTunables, applyFactPolicy, secondHop, entityFetch, entityGraphHop, dateFetch, markTopicFreshness, mmrSelect, capByGroup, expandNearby, entityStateChain, demoteSuperseded, pruneTail } from './search.js'
import { loadOrBuildSqlite } from './sqlite-index.js'
import { writeSlot, writeFact, writeImportant } from './write.js'
import { exportChatDay, copyDirTree, scanWorkspaces } from './export-chat.js'
import { ensureChunkVectors, embedTexts, cos, chunkKey, vectorStatus, ensureChunkVectorsQwen, qwenEmbedTexts, qwenRerank } from './embedding.js'
import {
  decodeSessionFile, findSessionFile, extractTurns,
  loadRecall, saveRecall, clearRecall, recallBlock,
} from './recall.js'

export const name = 'memory-keeper'
// 工具注册依赖 tools 服务：不声明 inject 时 ctx.tools 取不到
// （DSH 日志里 "cannot get property tools without inject" 就是在说这个）
export const inject = ['tools']

/**
 * 情绪/状态类闲聊：不该翻旧账（2026-11-12 加）。
 * 判据：① 有明确记忆触发词（记得/上次/什么时候/说过…）→ 一定不拦（他就是在问过去）；
 * ② 情绪词出现 ≥2 次 → 拦；③ 短句 + 情绪词开头/结尾 → 拦。
 * 命中的查询不检索，直接返回空——防「见缝就提」把旧事端出来。
 */
export function isCasualQuery(q) {
  const t = String(q || '').trim()
  if (!t) return false
  // ① 明确的记忆触发词 → 不拦
  if (/记得|上次|什么时候|哪天|哪次|说过|提过|聊过|那件事|以前|之前你/.test(t)) return false
  // ② 只有「极短纯情绪感叹句」才拦截（≤12 字且无明显对象/事件/疑问）——较长吐槽进正常检索
  const short = t.length <= 12 && !/[？?]|为什么|怎么办|怎么|是不是|能不能|帮我|给我/.test(t)
  if (!short) return false
  const emo = t.match(/累|烦|难受|难过|哭|委屈|气|不想|讨厌|没意思|闷|慌|焦虑|崩溃|唉|呜呜|T_T|丧|郁闷/g) || []
  if (/累死|烦死|困死|好累|好烦|好困|累啊|烦啊|困啊|难受|难过|委屈|崩溃|焦虑|郁闷|惨|穷|不想动|不想说|想哭/.test(t)) return true
  return emo.length >= 2
}

export const Config = Schema.object({
  workspace: Schema.string().default('')
    .description('工作区路径（对话记录在它下面的「对话记录/」，索引写在「.tools/」）。留空 = 用启动时的工作目录；建议填绝对路径'),
  memoryDir: Schema.string().default(join(homedir(), '.dsh', 'memory'))
    .description('记忆库目录'),
  agentsFile: Schema.string().default(join(homedir(), '.dsh', 'AGENTS.md'))
    .description('全局规则文件（persona_edit 可改）'),
  staleDays: Schema.number().default(90)
    .description('半衰期：关系片段超过这么多天就列成候选（只报不删）'),
  refreshMinutes: Schema.number().default(5)
    .description('状态卡缓存时长（分钟）：每次组装 system prompt 时超过这个间隔才重算'),
  embeddingEnabled: Schema.boolean().default(true)
    .description('memory_search 是否加本地向量召回（bge-small-zh，懒加载）'),
  twoHopEnabled: Schema.boolean().default(true)
    .description('按需二跳：一跳命中且有指代/未定状态/低置信时，用 Top-2 的稀有词补 1~2 条（独立小配额，不挤一跳）'),
  idfCoverageAlpha: Schema.number().default(0.3)
    .description('RRF 融合的 IDF 覆盖加权（乘性）：rrf × (1 + α·cov)，0 = 关。cov = query 稀有词在结果里的覆盖占比；0.3 是温和值，别调大（会压过 RRF）'),
  mmrEnabled: Schema.boolean().default(false)
    .description('MMR 去冗余（实验性）：截 Top-K 时按「相关度 − 与已选结果相似度」选。注意：dev 100 题实测负收益（同事件证据轮文本相似度高，会被当冗余挤掉）——默认关，想实验可开'),
  mmrLambda: Schema.number().default(0.75)
    .description('MMR 相关度权重（0~1，越大越偏相关；0.75 = 相关为主、少量去重）'),
  capPerDay: Schema.number().default(0)
    .description('挤占治理（实验性）：同一天/同会话的块最多占 top 里的 N 条，超额后移到队尾（0 = 关）。dev 100 题实测限 2 负收益 -2.3pp（证据轮常同天集群），默认关'),
  entityEnabled: Schema.boolean().default(true)
    .description('实体召回：query 里出现索引中的高辨识度实体名（钩子/引号短名/书名）时，直接补该实体的行（独立小配额）'),
  entityGraphEnabled: Schema.boolean().default(false)
    .description('实体共现跳（2026-12-05 加，实验性）：query 命中实体 A 时，沿「同块共现≥2 的 Top-5 邻居」跳到 B，在含 B 的块里用原 query 其余词重打分补 1~2 条。dev 100 题实测 51 触发 0 命中（图里泛词/跨词碎片太多）——先治实体表质量再开'),
  pruneEnabled: Schema.boolean().default(true)
    .description('保守型尾部剪枝（2026-12-06 加）：过闸门后不再硬塞满 top——只剪「词面弱命中（hits<2）+ 向量明显掉崖」的尾巴，前 4 条与扩展块永不剪；省 token、降噪声'),
  nearbyExpand: Schema.boolean().default(false)
    .description('邻近轮展开（2026-12-05 加，实验性）：命中块同文件 ±2 行追加（独立不占 top）。检索交付 any +4.5pp，但 200 题判分综合 A 无净增（短对话 +2.0、长对话 -2.9，无条件全开噪声拖累）——默认关；想开可配 true'),
  stateChain: Schema.boolean().default(true)
    .description('改口补捞（2026-12-05 加，借鉴 #3 溟月的心）：一跳命中后，对 query 里最稀有的词只补「其后显式含变更词（改成/推迟/取消/换了/之前说错/别再提/翻篇）的最晚一条」，治「之前说X后来改成Y」的题。纯代码零模型零成本，默认开'),
  autoExportChat: Schema.boolean().default(true)
    .description('每日对话自动导出（2026-12-05 加）：每天第一次构建状态卡时，检查昨日的 对话记录/YYYY-MM/YYYY-MM-DD.md 是否存在，不存在就自动导出——不再靠规则自觉跑 export-convo.js。幂等，失败静默'),
  exportWorkspaces: Schema.array(Schema.string()).default([])
    .description('要导出的对话工作区筛选（默认空 = 导出**所有**工作区的会话；填了才只导指定工作区）'),
  chatExportDir: Schema.string().default('')
    .description('对话记录保存位置（2026-12-05 加）：留空 = 默认放在记忆库目录下的「对话记录/」——记忆库默认在 C 盘用户目录（~/.dsh/memory/对话记录），和工作区解耦；**不建议改回工作区**（工作区换路径/被删，对话记录会跟着丢）。可改成其他绝对路径，面板里也能直接改'),
  personas: Schema.array(Schema.object({
    id: Schema.string().required().description('这条鱼的 id（也作为记忆库里的子目录名，如 dsh/qq）'),
    workspace: Schema.string().required().description('该鱼的工作区绝对路径（按会话 cwd 匹配）'),
  })).default([])
    .description('多鱼路由（2026-12-06 加）：留空 = 单鱼模式（根目录共享）；填了按当前会话 cwd 匹配——人设文件读记忆库/<id>/、对话记录读 对话记录/<工作区名>/'),
  dateIndexEnabled: Schema.boolean().default(true)
    .description('日期直达：query 里带日期（昨天/上周三/11月8日…）时，直接取那一天的块（独立小配额）'),
  lifecycleEnabled: Schema.boolean().default(true)
    .description('生命周期·新旧：同主题多条命中时，把旧条目标「历史·可能过时」（只标注，不删不改内容）'),
  compressRecallEnabled: Schema.boolean().default(true)
    .description('压缩后补原文：把被摘要掉的最近几轮原话重新注入（维持到下次压缩）'),
  compressRecallTurns: Schema.number().default(10)
    .description('补原文最多取几轮（1 轮 ≈ 一来一回；轮数是主控）'),
  compressRecallPerMessageChars: Schema.number().default(1200)
    .description('补原文单条消息字数上限：超长回复只截开头，防止一条吃掉整轮额度'),
  compressRecallChars: Schema.number().default(12000)
    .description('补原文字数安全阀（正常不触发；触发则从最旧的整轮开始丢）'),
  minRelevanceScore: Schema.number().default(0.5)
    .description('向量最高余弦低于此值就判「本次没有可靠记忆」，而不是硬塞弱相关块（第一道防编造闸门）。0.5 是在 bge-small-zh-v1.5 + 502 块语料上标定的：无答案查询最高 0.447，有答案最低 0.565；换模型 / 改切块 / 大批量写入后要重新标定'),
  dateBoostEnabled: Schema.boolean().default(true)
    .description('日期软加分：查询里出现「三天前 / 上周 / 上个月 / 2026-11-01」这类时间词时，该日期的块排序提前。只影响排序，不改原始分、不影响 0.50 闸门；没有时间词的查询完全不触发'),
  dateBoost: Schema.number().default(0.1)
    .description('日期软加分幅度（0.1 = 排序分 ×1.1；前后一天给一半）。要小，别压过内容相关性'),
  resultChars: Schema.number().default(400)
    .description('memory_search 返回时每条给模型看的字数上限（命中会补整行）。只控显示预算，不影响检索与打分'),
  contextLines: Schema.number().default(1)
    .description('memory_search 命中后附几行上下文（前/后各 N 行，都过时间窗口）。0 = 不附，最省 token'),
  recentMonths: Schema.number().default(6)
    .description('日记的「遗忘线」：默认只检索最近 N 个月的日记，更老的算忘了——不删、不进检索，想翻可带明确日期问或传 includeOld。0 = 不遗忘'),
  recencyHalfLife: Schema.number().default(0)
    .description('RRF 之后的时间衰减半衰期（天）。0 = 关闭（默认，保持旧行为）；高强度日常建议开 30：有日期的块按半衰期降权，底线 0.3，防老记忆压过新状态'),
  slotFile: Schema.string().default('槽位.md')
    .description('槽位文件名（记忆库里，含〔槽:〕行）。默认 15-槽位.md；记忆库序号不一样的可改成自己的文件名'),
  scheduleFile: Schema.string().default('日程.md')
    .description('日程文件名（状态卡「日程」读它）。别人的记忆库序号不同可改'),
  portraitFile: Schema.string().default('用户画像.md')
    .description('画像文件名（今日快照的硬约束读它）。别人的记忆库序号不同可改'),
  selfFile: Schema.string().default('自我.md')
    .description('自我/人设文件名（人设快照读它）。别人的记忆库序号不同可改'),
  notesFile: Schema.string().default('自己想的.md')
    .description('「我自己想的」文件名（状态卡读它）。别人的记忆库序号不同可改'),
  personaNames: Schema.array(Schema.string()).default([])
    .description('日记里「合写多节」的节名（如两个角色各写一节）。填了才会检查每节是否补全；不填就不判断'),
  qwenEnabled: Schema.boolean().default(false)
    .description('2026-11-11 加：优先用远程 Qwen（embedding + rerank），失败自动回退本地 bge-small。关掉 = 完全本地'),
  qwenApiKey: Schema.string().default('')
    .description('百炼 API key（也可用环境变量 DASHSCOPE_API_KEY）。留空且无环境变量 = 不启用 Qwen'),
  qwenEmbedding: Schema.boolean().default(true)
    .description('检索向量是否用 Qwen（维度见 qwenDimensions，默认 1024）；失败回退 bge-small。仅在 qwenEnabled 打开时生效'),
  qwenRerank: Schema.boolean().default(true)
    .description('RRF 之后是否用 Qwen rerank 重排；失败跳过（用 RRF 顺序）。仅在 qwenEnabled 打开时生效'),
  qwenTimeoutMs: Schema.number().default(5000)
    .description('Qwen 单次调用超时（毫秒）。超时即视为失败并回退本地'),
  qwenDimensions: Schema.number().default(1024)
    .description('Qwen 向量维度（默认 1024；实测 1024 与 2560 的 hit@10 持平，1024 存储减半。改了会自动重建块向量）'),
})

// 插件版本（面板标题显示）：package.json 的 version，启动时读一次
const PLUGIN_VERSION = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '' } catch { return '' }
})()

export async function apply(ctx, config = {}) {  const cfg = {
    workspace: config.workspace || process.cwd(),
    memoryDir: config.memoryDir || join(homedir(), '.dsh', 'memory'),
    agentsFile: config.agentsFile || join(homedir(), '.dsh', 'AGENTS.md'),
    staleDays: Number(config.staleDays ?? 90),
    refreshMinutes: Number(config.refreshMinutes ?? 5),
    embeddingEnabled: config.embeddingEnabled !== false,
    twoHopEnabled: config.twoHopEnabled !== false,
    idfCoverageAlpha: Number(config.idfCoverageAlpha ?? 0.3),
    mmrEnabled: config.mmrEnabled === true,
    mmrLambda: Number(config.mmrLambda ?? 0.75),
    capPerDay: Math.max(0, Number(config.capPerDay ?? 0)),
    entityEnabled: config.entityEnabled !== false,
    entityGraphEnabled: config.entityGraphEnabled === true,
    pruneEnabled: config.pruneEnabled !== false,
    nearbyExpand: config.nearbyExpand === true,
    stateChain: config.stateChain !== false,
    autoExportChat: config.autoExportChat !== false,
    exportWorkspaces: Array.isArray(config.exportWorkspaces) ? config.exportWorkspaces.map(String) : [],
    dateIndexEnabled: config.dateIndexEnabled !== false,
    lifecycleEnabled: config.lifecycleEnabled !== false,
    compressRecallEnabled: config.compressRecallEnabled !== false,
    compressRecallTurns: Number(config.compressRecallTurns ?? 10),
    compressRecallPerMessageChars: Number(config.compressRecallPerMessageChars ?? 1200),
    compressRecallChars: Number(config.compressRecallChars ?? 12000),
    minRelevanceScore: Number(config.minRelevanceScore ?? 0.5),
    dateBoostEnabled: config.dateBoostEnabled !== false,
    dateBoost: Number(config.dateBoost ?? 0.1),
    resultChars: Number(config.resultChars ?? 400),
    contextLines: Number(config.contextLines ?? 1),
    recentMonths: Number(config.recentMonths ?? 6),
    recencyHalfLife: Number(config.recencyHalfLife ?? 0),
    slotFile: String(config.slotFile || '槽位.md'),
    scheduleFile: String(config.scheduleFile || '日程.md'),
    portraitFile: String(config.portraitFile || '用户画像.md'),
    selfFile: String(config.selfFile || '自我.md'),
    notesFile: String(config.notesFile || '自己想的.md'),
    personaNames: Array.isArray(config.personaNames) ? config.personaNames : [],
    chatExportDir: String(config.chatExportDir || ''),
    // Qwen（2026-11-11）：API 优先、失败回退本地。key 优先配置项，其次环境变量
    // 2026-12-03 改：默认关 Qwen（本地 bge-small 够用；要开在配置里显式写 qwenEnabled: true）
    qwenEnabled: config.qwenEnabled === true,
    qwenApiKey: String(config.qwenApiKey || process.env.DASHSCOPE_API_KEY || ''),
    qwenEmbedding: config.qwenEmbedding !== false,
    qwenRerank: config.qwenRerank !== false,
    qwenTimeoutMs: Number(config.qwenTimeoutMs ?? 5000),
    qwenDimensions: Number(config.qwenDimensions ?? 1024),
  }
  const LOG = join(homedir(), '.dsh', 'memory-keeper.log')
  const RECALL_FILE = join(homedir(), '.dsh', 'compress-recall.json')
  // 面板旋钮（返回层 token 预算）：存独立 JSON，优先级高于 profile 配置。
  // 为什么不让面板直接改 cordis.patch.yml：那是宿主启动配置，写坏了整份 profile 起不来；
  // 独立文件写坏了最多是回落到默认值。
  const TUNABLES_FILE = join(homedir(), '.dsh', 'memory-keeper-tunables.json')
  // Qwen key 独立存一个文件（2026-11-11 用户要求）：删 key 时连文件一起删，不留残渣。
  // 文件里带一句警告——万一被翻到，也知道这是本机凭据、不许外传。
  const QWEN_KEY_FILE = join(homedir(), '.dsh', 'memory-keeper-qwen-key.json')
  const readQwenKey = () => {
    try {
      if (!existsSync(QWEN_KEY_FILE)) return ''
      const j = JSON.parse(readFileSync(QWEN_KEY_FILE, 'utf8'))
      return String(j?.key || '')
    } catch { return '' }
  }
  const writeQwenKey = (key) => {
    try {
      writeFileSync(QWEN_KEY_FILE, JSON.stringify({
        _warning: '本地凭据，禁止外泄：不要复制、不要发人、不要上传。删除请用面板「删除 key」。',
        key,
        savedAt: new Date().toISOString(),
      }, null, 2), 'utf8')
      return true
    } catch { return false }
  }
  const deleteQwenKey = () => {
    try {
      if (existsSync(QWEN_KEY_FILE)) { unlinkSync(QWEN_KEY_FILE); return true }
      return false
    } catch { return false }
  }
  const readTunables = () => {
    try {
      const j = JSON.parse(readFileSync(TUNABLES_FILE, 'utf8'))
      return j && typeof j === 'object' ? j : {}
    } catch { return {} }
  }
  const writeTunables = (patch) => {
    const next = { ...readTunables(), ...patch }
    for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k]
    try { writeFileSync(TUNABLES_FILE, JSON.stringify(next, null, 2), 'utf8') } catch { /* 写不进去就用旧值，不炸 */ }
    return next
  }
  /** 面板值 > profile 配置 > 默认值（夹回安全区间，见 clampTunables） */
  const effectiveTun = () => clampTunables(readTunables(), { contextLines: cfg.contextLines, resultChars: cfg.resultChars })
  /** 对话记录目录（2026-12-05 加）：面板值 > profile 配置 > 默认记忆库下的「对话记录」子目录。
   *  chatExportDir 存的是**父目录**，对话记录放它下面的「对话记录/」里（防文件散落在桌面等位置）。 */
  const chatDir = () => {
    const t = readTunables()
    const v = String(t.chatExportDir !== undefined && t.chatExportDir !== null ? t.chatExportDir : (cfg.chatExportDir || '')).trim().replace(/[\\/]+$/, '')
    return v ? (basename(v) === '对话记录' ? v : join(v, '对话记录')) : join(cfg.memoryDir, '对话记录')
  }
  // 多鱼路由（2026-12-06 加）：按当前会话 cwd 匹配 persona；无 personas 配置时 cur=null（单鱼模式，行为完全不变）
  const _normWs = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const personaList = (Array.isArray(config.personas) ? config.personas : []).filter((p) => p && p.id && p.workspace)
  const _slugOfWs = (p) => {
    let base = _normWs(p).split('/').filter(Boolean).pop() || 'workspace'
    return base.replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(0, 40) || 'workspace'
  }
  // 工作区服务（cordis 服务需 inject 才能取）：拿不到就按单鱼模式（cur=null，行为不变）
  let workDir = null
  try {
    ctx.inject(['workingDirectory'], (wc) => { workDir = wc.workingDirectory })
  } catch { workDir = null }
  const curPersonaOf = (session) => {
    if (!personaList.length || !session) return null
    let cwd = ''
    try { cwd = workDir && session ? workDir.get(session) : '' } catch (e) {
      log('WARN', 'curPersonaOf: workingDirectory.get 失败：' + (e?.message || e))
      cwd = ''
    }
    if (!cwd) {
      log('WARN', `curPersonaOf: 拿不到 cwd（session=${session ? '有' : '无'}）`)
      return null
    }
    const c = _normWs(cwd)
    const exact = personaList.find((p) => _normWs(p.workspace) === c)
    if (exact) return exact
    // 子目录兜底（2026-12-06）：cd 进工作区子目录也按最长前缀匹配
    let best = null
    for (const p of personaList) {
      const w = _normWs(p.workspace)
      if (c.startsWith(w + '/') && (!best || w.length > _normWs(best.workspace).length)) best = p
    }
    if (!best) log('WARN', `curPersonaOf: cwd=${cwd} 不匹配任何 persona（${personaList.map((p) => p.workspace).join(' | ')}）`)
    return best
  }
  const curChatRoot = (session) => {
    const cur = curPersonaOf(session)
    return cur ? join(chatDir(), _slugOfWs(cur.workspace)) : chatDir()
  }
  // 多鱼 scope（2026-12-06）：根目录 = shared，记忆库/<id>/ = 该鱼专属
  const _memBase = () => String(cfg.memoryDir || '').replace(/\\/g, '/').replace(/\/+$/, '')
  const scopeOfChunk = (file) => {
    const f = String(file || '').replace(/\\/g, '/').toLowerCase()
    const base = _memBase().toLowerCase()
    if (!base || !f.startsWith(base + '/')) return 'shared'
    const head = f.slice(base.length + 1).split('/')[0]
    return personaList.some((p) => String(p.id).toLowerCase() === head) ? head : 'shared'
  }
  const annotateScopes = (chunks) => { for (const ch of chunks) if (!ch.scope) ch.scope = scopeOfChunk(ch.file) }
  const recallFileFor = (cur) => (cur ? join(homedir(), '.dsh', 'compress-recall-' + cur.id + '.json') : RECALL_FILE)
  // 状态卡缓存清理回调（2026-12-07 加）：memory_save 写完后立刻刷，下一轮对话就能看到新条目
  let statusCacheClear = () => {}
  // 导出工作区选择（2026-12-06）：面板显式 exportMode > personas > cfg.exportWorkspaces（防雷：面板勾选不被 personas 覆盖）
  const exportWsList = () => {
    const t = readTunables()
    const mode = String(t.exportMode || '')
    if (mode === 'all') return []
    if (mode === 'selected') {
      const list = Array.isArray(t.exportWorkspaces) ? t.exportWorkspaces.map((x) => String(x || '').trim()).filter(Boolean) : []
      return list.length ? list : ['__none__'] // 全不选 = 一个都不导（防退化成全导）
    }
    return personaList.length ? personaList.map((p) => p.workspace) : cfg.exportWorkspaces
  }
  // 自动导出开关（2026-12-06）：面板 tunables 优先，其次 profile 配置（修「勾掉弹回」）
  const autoExportOn = () => {
    const t = readTunables()
    return t.autoExportChat !== undefined ? !!t.autoExportChat : cfg.autoExportChat
  }
  /** Qwen 配置：面板存的优先（面板改完立刻生效，不用重启），其次 profile 配置 */
  const qwenCfg = () => {
    const t = readTunables()
    return {
      enabled: t.qwenEnabled !== undefined ? !!t.qwenEnabled : cfg.qwenEnabled,
      // key 优先独立文件；tunables 里的旧字段留着做迁移兼容
      apiKey: readQwenKey() || String(t.qwenApiKey || '') || cfg.qwenApiKey || '',
      embedding: t.qwenEmbedding !== undefined ? !!t.qwenEmbedding : cfg.qwenEmbedding,
      rerank: t.qwenRerank !== undefined ? !!t.qwenRerank : cfg.qwenRerank,
      timeoutMs: cfg.qwenTimeoutMs,
      dimensions: Number(t.qwenDimensions || cfg.qwenDimensions || 1024),
    }
  }
  const INDEX_FILE = join(cfg.workspace, '.tools', 'memory-index.json')
  const SQLITE_INDEX_FILE = join(cfg.workspace, '.tools', 'memory-index.db')
  const VECTOR_FILE = join(cfg.workspace, '.tools', 'memory-vectors.json')
  const VECTOR_FILE_QWEN = join(cfg.workspace, '.tools', 'memory-vectors-qwen.json')
  const MENTIONS_FILE = join(cfg.memoryDir, '_mentions.json')
  const FLOW_FILE = join(cfg.memoryDir, '_flow.json')
  // 对话记录**不进**索引（2026-11-11 试过又撤回）：和日记同名、同一件事在日记/13/对话里重复，
  // 检索时几条讲同一件事，反而挤掉有效信息。要查对话原文走 chat_search，它现读现切。
  const searchDirs = [cfg.memoryDir, join(cfg.workspace, '日记')]
  const log = (level, ...args) => {
    try { appendFileSync(LOG, `[${new Date().toISOString()}] ${level} ${args.join(' ')}\n`, 'utf8') } catch { /* ignore */ }
  }
  // 骨架初始化（2026-12-03）：新用户记忆库为空时，自动生成必需文件的空白骨架。
  // 守则：只在文件不存在时建（绝不覆盖已有内容）；内容中性（不写作者的人设/偏好）。
  const ensureSkeleton = () => {
    // 旧序号兼容（2026-12-04 修）：新名不存在但旧序号名存在时**跳过**，不建空白骨架——
    // 否则老用户升级后会被新建的空白新文件「遮蔽」掉原文件（memFile 优先读新名）。
    const legacyOf = {
      '用户画像.md': '01-主人画像.md',
      '自我.md': '05-自我.md',
      '日程.md': '07-日程.md',
      '槽位.md': '15-槽位.md',
      '重要记忆.md': '13-重要记忆.md',
      '事实行.md': '14-事实行.md',
    }
    const files = [
      [cfg.portraitFile, '# 用户画像\n\n> 空白骨架，按需补：称呼、身份、偏好、习惯、身体情况、近况。\n'],
      [cfg.selfFile, '# 自我\n\n> 空白骨架，按需补：我是谁、人设、我在意的事。\n'],
      [cfg.scheduleFile, '# 日程\n\n> 空白骨架，按需补：近期安排（一行一条，带日期）。\n'],
      [cfg.slotFile, '# 槽位（结构化记忆槽）\n\n> 空白骨架。硬偏好/进行中/到期日程各填几行（`- 〔槽:...〕`），原地覆写、别追加。\n\n## 硬偏好 / 雷区（≤10 条）\n\n## 进行中（≤8 条）\n\n## 到期日程（≤5 条）\n'],
      ['进行中.md', '# 进行中\n\n> 空白骨架。手头没做完的事、下一步，一行一条，做完了删。\n'],
      ['重要记忆.md', '# 重要记忆\n\n> 空白骨架。关系片段一行一条：`- **YYYY-MM-DD** · 发生了什么 〔重要度 N〕`（`memory_save(kind=\'important\')` 会自动写）。\n'],
      ['事实行.md', '# 事实行\n\n> 空白骨架。带〔事实:ID〕的结构化事实，`memory_save(kind=\'fact\')` 会自动写；改口时传 replaces，旧行自动标〔状态:已取代〕。\n'],
    ]
    try { mkdirSync(cfg.memoryDir, { recursive: true }) } catch { /* ignore */ }
    for (const [name, body] of files) {
      const fp = join(cfg.memoryDir, String(name || ''))
      const legacy = legacyOf[String(name || '')]
      try {
        if (existsSync(fp)) continue
        if (legacy && existsSync(join(cfg.memoryDir, legacy))) continue
        writeFileSync(fp, body, 'utf8')
        log('INFO', `骨架已建：${name}`)
      } catch (e) { log('WARN', `骨架建失败 ${name}: ${e?.message || e}`) }
    }
  }
  try { ensureSkeleton() } catch (e) { log('WARN', '骨架初始化失败: ' + (e?.message || e)) }
  // SQLite 索引（2026-12-01）：默认用，失败自动回退 JSON——db 只是可重建索引，删了从 md 重建，不碰记忆库
  const loadIndex = (dirs) => {
    try { return loadOrBuildSqlite(dirs, SQLITE_INDEX_FILE) }
    catch (e) { log('WARN', 'SQLite 索引失败，回退 JSON：' + (e?.message || e)); return loadOrBuild(dirs, INDEX_FILE) }
  }
  // Qwen 熔断（2026-11-11）：连续失败 3 次 → 冷却 5 分钟，期间直接用本地。
  // 目的不是省调用，是别让每次检索都先卡 5 秒超时再回退。
  let qwenFailCount = 0
  let qwenCooldownUntil = 0
  const qwenDown = () => Date.now() < qwenCooldownUntil
  const qwenFail = () => {
    qwenFailCount += 1
    if (qwenFailCount >= 3) {
      qwenCooldownUntil = Date.now() + 5 * 60 * 1000
      qwenFailCount = 0
      log('WARN', 'Qwen 连续失败 3 次，冷却 5 分钟（期间用本地）')
    }
  }
  const qwenOk = () => { qwenFailCount = 0; qwenCooldownUntil = 0 }
  log('INFO', 'apply() 进入')
  log('INFO', `workspace=${cfg.workspace} memoryDir=${cfg.memoryDir}`)
  // workspace 配错（比如落到 profile 目录）不会报错，只会表现为「日记 0 篇、搜不到东西」，
  // 所以启动时先探一眼、不像工作区就在日志里喊一声。
  try {
    const looksLikeWorkspace = existsSync(join(cfg.workspace, '对话记录')) || existsSync(join(cfg.workspace, '日记'))
    if (!looksLikeWorkspace) {
      log('WARN', `workspace=${cfg.workspace} 下没有「对话记录/」或「日记/」，可能配错了——请在插件配置里显式填 workspace 绝对路径`)
    }
  } catch { /* 探测失败不影响启动 */ }

  // ── 压缩后补原文：监听 compaction/summary，把被摘要掉的最近几轮原话捞回来 ──
  // 摘要保住"做了什么"，保不住"当时怎么说的"。捞回来的原文写进缓存文件，
  // systemPrompt 那边用函数形式每轮现读——不靠定时器，也不在乎重启时机。
  const handleCompact = (session, event) => {
    if (!cfg.compressRecallEnabled) return
    try {
      const d = event?.data || {}
      const seqs = Array.isArray(d.shadowedSeqs) && d.shadowedSeqs.length
        ? d.shadowedSeqs.map(Number)
        : (d.shadowedRange && typeof d.shadowedRange.start === 'number' && typeof d.shadowedRange.end === 'number'
          ? Array.from({ length: d.shadowedRange.end - d.shadowedRange.start + 1 }, (_, k) => d.shadowedRange.start + k)
          : [])
      if (!seqs.length) { log('WARN', '压缩事件没带 shadowedSeqs/shadowedRange，跳过补原文'); return }
      const sid = session?.id || session?.sessionId || d.sessionId || ''
      const file = findSessionFile(sid)
      if (!file) { log('WARN', `补原文：找不到会话日志 session=${sid || '(空)'}`); return }
      const records = decodeSessionFile(file)
      const got = extractTurns(records, seqs, {
        maxTurns: cfg.compressRecallTurns,
        perMessageChars: cfg.compressRecallPerMessageChars,
        maxChars: cfg.compressRecallChars,
      })
      if (!got.text) { log('WARN', `补原文：${seqs.length} 条被压记录里没捞出对话`); return }
      saveRecall(recallFileFor(curPersonaOf(session)), {
        sessionId: sid,
        compactedAt: new Date().toISOString(),
        shadowedTokens: d.shadowedTokenCount ?? null,
        turns: got.turns,
        chars: got.chars,
        text: got.text,
      })
      log('INFO', `补原文：${got.turns} 轮 / ${got.chars} 字（被压 ${seqs.length} 条，token≈${d.shadowedTokenCount ?? '?'}）`)
    } catch (error) {
      log('WARN', '补原文失败：' + (error?.message || error))
    }
  }
  try {
    ctx.effect(() => {
      const off = ctx.on('session/event', (session, event) => {
        const t = event && event.type
        if (t === 'compaction/summary') handleCompact(session, event)
      })
      return () => { try { if (typeof off === 'function') off() } catch { /* ignore */ } }
    }, 'memory-keeper: 压缩后补原文')
    log('INFO', '已挂压缩补原文')
  } catch (error) {
    log('WARN', '挂压缩补原文失败：' + (error?.message || error))
  }

  // 自动导出当天只跑一次（含「0 条消息」）：避免没导出的日子每 5 分钟全盘解压扫会话日志
  let lastAutoExportKey = ''
  const build = (opts = {}) => {
    try { iamSnapshot(cfg.memoryDir, cfg.selfFile) } catch { /* ignore */ }
    // 每日对话自动导出（2026-12-05 加）：**每次只导昨天一天**（不批量补历史、不带 force），
    // 幂等（文件存在即跳过），失败静默，不阻塞状态卡
    if (autoExportOn()) {
      try {
        // 守卫：workspace 没填/不可用时跳过；写入目标已是 chatDir（不再写 profile），无需再判 process.cwd()
        if (cfg.workspace && existsSync(cfg.workspace)) {
          const y = localDate(Date.now() - DAY)
          const key = `${y}|${chatDir()}`
          if (key !== lastAutoExportKey) {
            lastAutoExportKey = key
            const res = exportChatDay({ ws: cfg.workspace, day: y, wsList: exportWsList(), outRoot: chatDir() })
            if (res && !res.skipped) log('INFO', `对话记录自动导出：${y} → ${res.path}（${res.kb} KB / ${res.sessions} 会话）`)
            else if (res && res.reason === 'no messages') log('INFO', `对话记录自动导出：${y} 没有消息（跳过，本次刷新不再重扫）`)
            else if (res && !res.ok) log('WARN', '对话记录自动导出失败：' + res.reason)
          }
        }
      } catch { /* ignore */ }
    }
    return buildStatus({
      today: localDate(),
      tomorrow: localDate(Date.now() + DAY),
      workspace: cfg.workspace,
      memoryDir: cfg.memoryDir,
      staleDays: cfg.staleDays,
      mentions: loadMentions(MENTIONS_FILE),
      selfFile: cfg.selfFile,
      chatDir: opts.chatRoot || chatDir(),
      personaNames: cfg.personaNames,
      slotFile: cfg.slotFile,
      scheduleFile: cfg.scheduleFile,
      portraitFile: cfg.portraitFile,
      notesFile: cfg.notesFile,
      dailyFlow: !!opts.dailyFlow,
      personaId: opts.personaId || '',
    })
  }

  // ── memory_check 工具 ─────────────────────────────────
  try {
    ctx.tools.register(defineTool({
      name: 'memory_check',
      description: '看记忆健康：日记进度、体积、日程、过期项；会话一长就该写交接了',
      parameters: {},
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            today: { type: 'string' },
            diaryTotal: { type: 'number' },
      workspaceMissing: { type: 'boolean' },
            diaryToday: { type: 'boolean' },
            diaryYesterday: { type: 'boolean' },
            diaryGaps: { type: 'array', items: { type: 'string' } },
            memoryKb: { type: 'number' },
            memoryBackupsKb: { type: 'number' },
            scheduleToday: { type: 'array', items: { type: 'string' } },
            scheduleTomorrow: { type: 'array', items: { type: 'string' } },
            handnoteStale: { type: 'number' },
            staleCandidates: { type: 'number' },
            sessionMessages: { type: 'number' },
            sessionTurns: { type: 'number' },
            handoffHint: { type: 'string' },
            chunkTotal: { type: 'number' },
            chunkBySource: { type: 'object', additionalProperties: true },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: value.text }]
        },
      },
      async execute(_args, exec) {
        const cur = curPersonaOf(exec?.agent?.session)
        const r = build({ personaId: cur?.id, chatRoot: cur ? join(chatDir(), _slugOfWs(cur.workspace)) : chatDir() })
        // 索引块数 + 来源分布（2026-11-12 加）：为「将来要不要分库」埋观测点。
        // 不参与任何检索决策，只报数——块数逼近阈值时这里能先看见。
        let chunkTotal = 0
        let chunkBySource = {}
        try {
          const { index } = loadIndex(searchDirs)
          chunkTotal = index.chunks.length
          for (const c of index.chunks) {
            const s = c.source || 'memory'
            chunkBySource[s] = (chunkBySource[s] || 0) + 1
          }
        } catch { /* 索引读不到就不报，不影响其它状态 */ }
        // 会话轮数/消息数：消息多 ≠ 上下文满，只作参考；真实百分比以界面为准
        let messages = 0
        let turns = 0
        try {
          const log = exec?.agent?.session?.log
          if (Array.isArray(log)) {
            messages = log.length
            turns = log.filter(e => e?.type === 'turn/start').length
          } else if (Array.isArray(exec?.agent?.session?.messages)) {
            messages = exec.agent.session.messages.length
          }
        } catch { /* ignore */ }
        const handoffHint = (turns >= 80 || messages >= 2500)
          ? `- 交接提醒：会话已经 ${turns} 轮 / ${messages} 条消息。上下文百分比以用户界面为准（插件拿不到），他要是说"有点长了"，就写一笔交接`
          : ''
        const srcLine = chunkTotal
          ? `- 索引：${chunkTotal} 块（${Object.entries(chunkBySource).map(([k, v]) => `${k} ${v}`).join(' / ')}）`
          : ''
        const baseText = srcLine ? `${r.text}\n${srcLine}` : r.text
        const text = handoffHint === '' ? baseText : `${baseText}\n${handoffHint}`
        return {
          text,
          today: r.raw.today,
          diaryTotal: r.raw.diaries.total,
          diaryToday: r.raw.diaries.hasToday,
          diaryYesterday: r.raw.yesterdayWritten,
          diaryGaps: r.raw.diaryGaps,
          memoryKb: r.raw.sizeKb,
          memoryBackupsKb: r.raw.backupsKb,
          scheduleToday: r.raw.schedule.today,
          scheduleTomorrow: r.raw.schedule.tomorrow,
          handnoteStale: 0, // 手札功能已删（2026-12-03 删死代码）；字段保留兼容旧面板
          staleCandidates: r.raw.stale.stale.length,
          sessionMessages: messages,
          sessionTurns: turns,
          handoffHint,
          chunkTotal,
          chunkBySource,
          workspaceMissing: !!r.raw.workspaceMissing,
        }
      },
    }))
    log('INFO', '已注册工具 memory_check')
  } catch (error) {
    log('WARN', '注册 memory_check 失败', error?.message ?? String(error))
  }

  // ── persona_edit 工具（自主改人设，自动备份）────────────
  try {
    ctx.tools.register(defineTool({
      name: 'persona_edit',
      description: '改人设/记忆文件：自动备份 + 记变更日志；自主调整性格或规则时必须走它',
      parameters: {
        file: {
          type: 'string',
          required: true,
          description: '05/01/07/08/00/AGENTS 或绝对路径',
        },
        mode: {
          type: 'string',
          required: true,
          enum: ['replace', 'append'],
          description: 'replace=替换（oldText 须唯一）；append=追加',
        },
        oldText: {
          type: 'string',
          description: '要替换的原文（带足够上下文）',
        },
        newText: {
          type: 'string',
          required: true,
          description: '新内容',
        },
        reason: {
          type: 'string',
          description: '为什么改（写进变更日志）',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            file: { type: 'string' },
            backup: { type: 'string' },
            bytes: { type: 'number' },
            moved: { type: 'array', items: { type: 'string' } },
          },
        },
        render(_args, value) {
          const extra = value.moved?.length ? `；归档了 ${value.moved.length} 份旧备份` : ''
          return [{ type: 'text', text: `已改 ${value.file}（${value.bytes} bytes）；备份：${value.backup}${extra}` }]
        },
      },
      async execute(args, exec) {
        const cur = curPersonaOf(exec?.agent?.session)
        const target = resolvePersonaFile(args.file, cfg, cur?.id)
        const result = backupAndWrite({
          file: target,
          mode: args.mode,
          oldText: args.oldText,
          newText: args.newText,
          reason: args.reason,
          cfg,
        })
        log('INFO', `persona_edit ${target} ${args.mode}`)
        return result
      },
    }))
    log('INFO', '已注册工具 persona_edit')
  } catch (error) {
    log('WARN', '注册 persona_edit 失败', error?.message ?? String(error))
  }

  // ── 检索日志（2026-11-14，P0 观测）：查什么、命中了什么、最终注入了什么、是否被跳过
  // 只存脱敏摘要（query 截 60 字），不存完整对话；文件可随时删，建议保留 30 天。
  const SEARCH_LOG = join(cfg.workspace, '.tools', 'memory-search-log.jsonl')
  const logSearch = (entry) => {
    try {
      appendFileSync(SEARCH_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8')
    } catch { /* 日志失败不影响检索 */ }
  }

  // ── memory_search 工具：bigram 分词检索（轻量、零模型）──────
  try {
    ctx.tools.register(defineTool({
      name: 'memory_search',
      description: '按意思找旧记忆（词面+向量）。问"记过的事/偏好"用它；问"原话"用 chat_search。搜不到就换说法再搜（同义词仍可能漏）。',
      parameters: {
        query: { type: 'string', required: true, description: '想找什么，关键词或一句话' },
        top: { type: 'number', description: '返回几条，默认 10（答案常在 6~15 名；要更多显式传 top）' },
        beforeDate: { type: 'string', description: '只搜这个日期（YYYY-MM-DD）及之前；不传=不限' },
        includeOld: { type: 'boolean', description: '连更老的日记一起搜（默认只搜最近 6 个月；带明确日期会自动放开）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            rebuilt: { type: 'boolean' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  file: { type: 'string' },
                  line: { type: 'number' },
                  text: { type: 'string' },
                  score: { type: 'number' },
                  date: { type: 'string' },
                  hits: { type: 'number' },
                  why: { type: 'array', items: { type: 'string' } },
                  from: { type: 'array', items: { type: 'string' } },
                  full: { type: 'string' },
                  context: { type: 'array', items: { type: 'string' } },
                  rerank: { type: 'number' },
                  speaker: { type: 'string' },
                  status: { type: 'string' },
                  precision: { type: 'string' },
                  history: { type: 'boolean' },
                  processed: { type: 'boolean' },
                  historyNow: { type: 'boolean' },
                },
              },
            },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: value.text }]
        },
      },
      async execute(args, exec) {
        const cur = curPersonaOf(exec?.agent?.session)
        const top = args.top ?? 10
        const beforeDate = args.beforeDate || null
        // 克制：情绪/状态闲聊不翻旧账（2026-11-12）
        if (isCasualQuery(args.query)) {
          log('INFO', `memory_search "${args.query}" → 跳过（情绪闲聊，不翻旧账）`)
          logSearch({ skipped: 'casual', query: String(args.query).slice(0, 60) })
          return { text: `检索「${args.query}」：这是当下的情绪/状态闲聊，不翻旧账。\n`, rebuilt: false, results: [] }
        }
        // 短句/指代词 → 拼上次检索的 query（2026-12-02 加）：日常省词（「那个」「老样子」）时
        // 自动带上上一轮检索的核心词，零成本解决大部分指代漏检。用拼后的 query 检索，日志仍记原话。
        let query = String(args.query)
        const qShort = query.trim().length <= 8 || /这|那|它|上次|老样子|那个|这个/.test(query)
        if (qShort) {
          try {
            const lq = JSON.parse(readFileSync(join(cfg.memoryDir, cur ? '_lastQuery-' + cur.id + '.json' : '_lastQuery.json'), 'utf8'))
            // 只拼 10 分钟内的上次检索；存的是「原始 query」，拼完不写回（防滚雪球越拼越长）
            if (lq && lq.q && lq.q !== query && Date.now() - (Number(lq.at) || 0) < 600000) query = lq.q + ' ' + query
          } catch { /* 没有上次就不拼 */ }
        }
        try { writeFileSync(join(cfg.memoryDir, cur ? '_lastQuery-' + cur.id + '.json' : '_lastQuery.json'), JSON.stringify({ q: String(args.query), at: Date.now() }), 'utf8') } catch { /* ignore */ }
        const qc = qwenCfg() // 面板保存的 key/开关优先，其次 profile 配置
        const { index, rebuilt } = loadIndex(searchDirs)
        annotateScopes(index.chunks) // 多鱼：给记忆库块标 scope（根=shared / <id> 专属）
        // 查询里带时间词才触发日期软加分；不带时间词的查询，排序跟以前完全一样
        const queryDate = resolveQueryDate(query) || null
        const boostDate = cfg.dateBoostEnabled ? queryDate : null
        // 日记遗忘线：默认只搜最近 recentMonths 个月的日记（更老的算忘了，不删）。
        // 查询里带明确日期、或传 includeOld 时放开——「想翻随时能翻」。
        let afterDate = null
        if (cfg.recentMonths > 0 && !args.includeOld && !queryDate) {
          const d = new Date()
          d.setMonth(d.getMonth() - cfg.recentMonths)
          afterDate = d.toISOString().slice(0, 10)
        }
        // 词面输入端始终取 top*4：原来关 Qwen rerank 时只取 top（15 条），词面+向量并集只有 23~30 条，
        // 出口把池放大也没货可装。200 题实测输入端 60：候选 any +1.3pp、交付 any +2.6pp（向量端本来就是 top*4）。
        let results = searchMemory(index, query, top * 4, { boostDate, dateBoost: cfg.dateBoost, beforeDate: args.beforeDate, afterDate })
        let vectorUsed = false
        let v1 = null // 向量最高余弦；null = 没跑向量（纯词面模式不设闸门）
        let vecResults = [] // 向量候选（_vec 留档/pruneTail 前置用）——必须在 embeddingEnabled 分支外声明
        if (cfg.embeddingEnabled) {
          try {
            // 1) 块向量：优先 Qwen（失败/熔断则回退本地 bge-small）
            let vecMap = null
            let usedQwen = false
            if (qc.enabled && qc.embedding && qc.apiKey && !qwenDown()) {
              try {
                vecMap = await ensureChunkVectorsQwen(index, VECTOR_FILE_QWEN, { apiKey: qc.apiKey, timeoutMs: cfg.qwenTimeoutMs, dimensions: qc.dimensions }, log)
                if (vecMap && vecMap.size) { usedQwen = true; qwenOk() }
                else vecMap = null
              } catch (e) {
                log('WARN', 'Qwen 块向量失败，回退本地：' + (e?.message || e))
                qwenFail()
                vecMap = null
              }
            }
            if (!vecMap) { vecMap = await ensureChunkVectors(index, VECTOR_FILE, log); usedQwen = false }
            if (vecMap && vecMap.size) {
              // 2) query 向量必须跟块向量同一模型
              let qv
              if (usedQwen) {
                try {
                  const [q] = await qwenEmbedTexts([query], { apiKey: qc.apiKey, timeoutMs: cfg.qwenTimeoutMs, dimensions: qc.dimensions })
                  qv = q
                } catch (e) {
                  log('WARN', 'Qwen query 向量失败，回退本地 bge：' + (e?.message || e))
                  qwenFail()
                  vecMap = await ensureChunkVectors(index, VECTOR_FILE, log)
                  usedQwen = false
                }
              }
              if (!usedQwen) {
                const [q] = await embedTexts([query])
                qv = q
              }
              const scored = []
              // 候选集跟词面路共用 eligibleChunks——时间窗口只有一处实现，
              // 不再靠「记得两边都改」。漏一路的话未来记忆会静默漏回来。
              for (const c of eligibleChunks(index.chunks, beforeDate, afterDate)) {
                const v = vecMap.get(chunkKey(c))
                if (v) scored.push({ c, s: cos(qv, v) })
              }
              scored.sort((a, b) => b.s - a.s)
              v1 = scored[0]?.s ?? 0
              vecResults = scored.slice(0, top * 4).map((x) => {
                const item = {
                  file: x.c.file, line: x.c.line, text: x.c.text,
                  score: Math.round(x.s * 100) / 100, hits: 0, why: [],
                }
                if (x.c.date) item.date = x.c.date // 没日期就不加这个键：带 undefined 的键会让工具的 JSON 校验失败
                return item
              })
              if (vecResults.length) {
                // 日常近事优先 vs 翻旧账：双配额 + 翻旧账词关闭衰减（2026-12-02 加）
        // 翻旧账词（以前/去年/记得吗…）→ 完全关衰减，旧事不被压
        const isOldQuery = /以前|去年|之前|记得吗|那时候|老早|当年|那时|小时候/.test(query)
        const recencyHalf = (cfg.recencyHalfLife > 0 && !isOldQuery) ? cfg.recencyHalfLife : 0
        const poolN = Math.max(top * 4, top)
        if (recencyHalf > 0) {
          // 双配额：衰减版取前 (top-3)，纯相关版补 3 条，保证旧事不被压死
          const decayed = rrfMerge(results, vecResults, poolN, 60, { halfLifeDays: recencyHalf, today: localDate(), query, df: index.df, N: index.chunks.length, alpha: cfg.idfCoverageAlpha })
          const plain = rrfMerge(results, vecResults, poolN, 60, { halfLifeDays: 0, query, df: index.df, N: index.chunks.length, alpha: cfg.idfCoverageAlpha })
          const keepDecay = decayed.slice(0, Math.max(1, top - 3))
          const merged = [...keepDecay]
          for (const r of plain) {
            if (merged.length >= top) break
            if (!merged.some((m) => m.file === r.file && m.line === r.line)) merged.push(r)
          }
          results = merged
        } else {
          results = rrfMerge(results, vecResults, poolN, 60, { halfLifeDays: 0, query, df: index.df, N: index.chunks.length, alpha: cfg.idfCoverageAlpha })
        }
                vectorUsed = true
              }
            }
          } catch (error) {
            log('WARN', '向量检索失败，回退词面：' + (error?.message || error))
          }
        }
        // 3) rerank（Qwen）：RRF 之后对候选池重排；失败/熔断则保持 RRF 顺序
        if (results.length > 1 && qc.enabled && qc.rerank && qc.apiKey && !qwenDown()) {
          try {
            const pool = results.slice(0, Math.min(40, results.length))
            const rr = await qwenRerank(query, pool.map((r) => String(r.full ?? r.text ?? '')), { apiKey: qc.apiKey, topN: Math.min(pool.length, top), timeoutMs: cfg.qwenTimeoutMs })
            const reranked = rr.map((x) => ({ ...pool[x.index], rerank: Math.round((x.relevance_score ?? 0) * 1000) / 1000 })).filter(Boolean)
            if (reranked.length) { results = reranked; qwenOk() }
          } catch (e) {
            log('WARN', 'Qwen rerank 失败，保持 RRF 顺序：' + (e?.message || e))
            qwenFail()
          }
        }
        // 向量分留档（2026-12-06）：pruneTail 用 _vec 做掉崖判断；cleanResults 会删掉，不撞 schema
        if (vecResults.length) {
          const vecByKey = new Map(vecResults.map((r) => [`${r.file}:${r.line}`, r.score]))
          for (const r of results) { const v = vecByKey.get(`${r.file}:${r.line}`); if (v != null) r._vec = v }
        }
        // 多鱼 scope 过滤（2026-12-06）：按文件路径现算（结果对象没有 scope 字段）；无 personas / cur=null 时不过滤
        const keepScope = (r) => {
          if (!cur || !personaList.length) return true
          const s = scopeOfChunk(r.file)
          return s === 'shared' || s === String(cur.id).toLowerCase()
        }
        results = results.filter(keepScope)
        if (cfg.mmrEnabled && results.length > 1) {
          results = mmrSelect(results, top, { lambda: cfg.mmrLambda })
        } else if (cfg.capPerDay > 0 && results.length > 1) {
          results = capByGroup(results, top, { cap: cfg.capPerDay })
        } else if (results.length > top) {
          results = results.slice(0, top)
        }
        // 保守型尾部剪枝（2026-12-06 加，防雷版）：只剪「词面弱+向量掉崖」的尾巴；必须在辅助通道追加之前
        if (cfg.pruneEnabled) results = pruneTail(results, { v1, minRelevance: cfg.minRelevanceScore })
        // ── 邻近轮展开（2026-12-05 加）：命中块同文件 ±2 行追加（隐式指代证据常在前/后一轮；不占 top 名额）──
        let nearAdded = 0
        if (cfg.nearbyExpand && results.length) {
          try {
            const near = expandNearby(index, results, { span: 2, maxSource: 5, maxAdd: 6, beforeDate, afterDate })
            const fresh = near.filter((x) => !results.some((r) => r.file === x.file && r.line === x.line))
            if (fresh.length) { results = [...results, ...fresh]; nearAdded = fresh.length }
          } catch (e) { log('WARN', '邻近展开失败（不影响检索）：' + (e?.message || e)) }
        }
        // ── 二跳（2026-12-03 按需）：满足触发条件才补 1~2 条，独立小配额，不挤一跳 ──
        let hopAdded = 0
        if (cfg.twoHopEnabled && results.length) {
          const probe = results.slice(0, 3).map((r) => String(r.text ?? '')).join(' ')
          const clue = /后来|现在还|改了吗|上次|那个|之前说|还提吗/.test(String(args.query))
          const soft = /打算|暂定|准备/.test(probe)
          const lowConf = v1 !== null && v1 < cfg.minRelevanceScore * 1.2
          if (clue || soft || lowConf) {
            try {
              const hop = secondHop(index, results, { maxAdd: 2, beforeDate, afterDate })
              if (hop.length) { results = [...results, ...hop]; hopAdded = hop.length }
            } catch (e) { log('WARN', '二跳失败（不影响一跳）：' + (e?.message || e)) }
          }
        }
        // ── 改口补捞（2026-12-05 加，借鉴 #3 溟月的心）：对 query 最稀有词，只补「其后含变更词的最晚一条」──
        let stateAdded = 0
        if (cfg.stateChain && results.length) {
          try {
            const sc = entityStateChain(index, String(args.query), results, { maxAdd: 2, df: index.df, N: index.chunks.length, beforeDate, afterDate })
            const fresh = sc.filter((x) => !results.some((r) => r.file === x.file && r.line === x.line))
            if (fresh.length) { results = [...results, ...fresh]; stateAdded = fresh.length }
          } catch (e) { log('WARN', '改口补捞失败（不影响检索）：' + (e?.message || e)) }
        }
        // ── 实体召回（2026-12-03 加；2026-12-04 收窄）：只在问「最近/近况/现在」时补 ──
        // 2.2 100 题验证：常规查询补「实体最新块」触发 68 次命中 0 次，纯塞噪声；
        // 实体抽取/索引地基保留，等共现图（跨词跳）复用。
        let entityAdded = 0
        const recentAsk = /最近|近况|近来|现在|如今|还好吗|怎么样|最近在|这几天|这段/.test(String(args.query))
        if (cfg.entityEnabled && recentAsk && results.length) {
          try {
            const ents = entityFetch(index, query, { max: 2, beforeDate, afterDate })
            const fresh = ents.filter((x) => !results.some((r) => r.file === x.file && r.line === x.line))
            if (fresh.length) { results = [...results, ...fresh]; entityAdded = fresh.length }
          } catch (e) { log('WARN', '实体召回失败（不影响检索）：' + (e?.message || e)) }
        }
        // ── 实体共现跳（2026-12-05 加）：query 命中实体 → 沿共现图邻居 → 在含邻居的块里按 query 其余词重打分 ──
        let graphAdded = 0
        if (cfg.entityGraphEnabled && results.length) {
          try {
            const gs = entityGraphHop(index, query, { maxAdd: 2, beforeDate, afterDate })
            const fresh = gs.filter((x) => !results.some((r) => r.file === x.file && r.line === x.line))
            if (fresh.length) { results = [...results, ...fresh]; graphAdded = fresh.length }
          } catch (e) { log('WARN', '共现跳失败（不影响检索）：' + (e?.message || e)) }
        }
        // ── 日期直达（2026-12-03 加）：query 带日期时直接取那天的块（独立配额） ──
        let dateAdded = 0
        if (cfg.dateIndexEnabled && queryDate) {
          try {
            const ds = dateFetch(index, queryDate, query, { max: 2, beforeDate, afterDate })
            const fresh = ds.filter((x) => !results.some((r) => r.file === x.file && r.line === x.line))
            if (fresh.length) { results = [...results, ...fresh]; dateAdded = fresh.length }
          } catch (e) { log('WARN', '日期直达失败（不影响检索）：' + (e?.message || e)) }
        }
        // 辅助通道追加后再滤一遍（2026-12-06）：二跳/实体/日期/改口块可能是别的鱼的
        results = results.filter(keepScope)
        // 状态感知：按事实行的〔状态:〕区分现行/历史/已处理，并合并事实行与来源原文
        results = applyFactPolicy(results, { query, facts: parseFacts(cfg.memoryDir, localDate(), cur?.id) })
        // 生命周期·新旧（2026-12-03 加）：同主题多条时把旧条目标「历史·可能过时」，模型一眼分清新旧
        if (cfg.lifecycleEnabled) {
          try { markTopicFreshness(results) } catch { /* 标注失败不影响检索 */ }
        }
        // 旧状态后移（2026-12-06 加，防雷版）：非历史查询时 _latest 排前、_superseded 排后；历史查询保持原序
        results = demoteSuperseded(results, String(args.query))
        // ── 第一道防编造闸门 ──
        // 向量最高分都低于阈值，说明库里没有像样的东西；此时清空结果，
        // 明确告诉模型"没有可靠记忆"，而不是把低分弱相关块硬塞进去诱它编。
        // （0.5 是 bge-small-zh-v1.5 + 502 块语料上标定的：无答案查询 ≤0.447，有答案 ≥0.565）
        let fallback = false
        if (v1 !== null && v1 < cfg.minRelevanceScore) {
          fallback = true
          results = []
          log('INFO', `memory_search「${args.query}」兜底：向量最高 ${v1.toFixed(3)} < ${cfg.minRelevanceScore}`)
        }
        // 命中即「想起」：只记最近搜索时间，不涨提及次数（手标仍是加固主线）
        const mentions = loadMentions(MENTIONS_FILE)
        if (results.length && !saveMentions(MENTIONS_FILE, markSeen(mentions, results.slice(0, 3)))) {
          log('WARN', '「最近想起」没写进去（_mentions.json）——这次算白记')
        }
        const times = (r) => mentions[mentionKey(r.file, r.text)]?.count ?? 0
        // 返回层补全：给命中补整行原文与上下文（不碰检索，实现见 enrichResults）。
        // 旋钮每次现读：面板里改完立刻生效，不用重启，也不用动 cordis.patch.yml。
        // **必须在 lines 之前**：lines 渲染的就是 full / context，先拼行再补等于白做。
        const tun = effectiveTun()
        enrichResults(results, beforeDate, { contextLines: tun.contextLines, maxContext: tun.resultChars })
        // 来源分级（2026-12-01）：必须在 formatResultLines 之前填 speaker，否则渲染时还看不到
        const speakerOf = (r) => (/〔说话:([^〕]+)〕/.exec(String(r.full ?? r.text ?? '')) || [])[1]
        for (const r of results) {
          const sp = speakerOf(r)
          if (sp) r.speaker = sp
        }
        const lines = fallback
          ? ['本次没有可靠记忆。如果回答需要过去的事实，请明确说"助手没记到"，不要推测、不要编。']
          : results.length === 0
            ? [`没找到「${args.query}」——换个说法或补几个关键词再试；也可以先用 grep 兜底。`]
            : formatResultLines(results, times, { maxChars: tun.resultChars })
        // 检索到 ≠ 里面有答案：治「把相关块当答案拼」——实测的三种翻车正好是
        // 拿同话题下别的对象属性、别的编号数值、相近字段当答案
        const caution = results.length && !fallback
          ? '\n\n以下是相关记忆，**搜到不代表一定有答案**，请先核对是否直接回答本问题：\n1. **不拼凑、半知情必坦白**：没直接回答就说「没记到」；记忆不完整或未确认过具体细节时，明确区分记得的部分与拿不准的部分，绝不自行补全未提过的细节。\n2. **纠偏与最新优先**：用户顺带说错数字/日期/原因（非明确告知刚改了）时，按记忆真实情况自然纠偏，不顺着错数往下说；同件事有冲突或状态变化时，说明差异并以**日期最新**为准，别拿旧状态当现状。\n3. **分清主体与虚实**：分清本人 vs 亲友经历、计划/建议 vs 已发生。\n4. **克制**：用户仅表达当下情绪（累、烦、难过等）且未主动问起旧事时，不主动翻旧账。'
          : ''
        const statusNote = results
          .filter((r) => r.status)
          .map((r) => `- ${String(r.file || '').split(/[\\/]/).pop()}:${r.line} 〔${r.status}${r.history ? '·历史' : ''}${r.precision && r.precision !== '精确' ? `·${r.precision}` : ''}〕`)
        if (statusNote.length) {
          lines.push('', '状态说明（按事实行标注；「历史」表示可能已过时，别当现状）：', ...statusNote)
        }
        // 向量状态要**直接写在结果里**：装没装好、有没有降级，用户看一眼返回就知道，
        // 不用翻 README、也不用翻日志。
        let vecTag = ''
        if (vectorUsed) vecTag = '（向量+词面）'
        else if (cfg.embeddingEnabled) vecTag = '（仅词面：向量检索失败——多半是 sharp 没装好，见 README「sharp」那节）'
        else vecTag = '（仅词面：向量检索已关闭）'
        // 遗忘线也要自报：半年后老日记会突然开始被挡掉，不给提示容易被当成「记忆丢了/检索坏了」
        let oldTag = ''
        if (afterDate) {
          const skipped = index.chunks.filter((c) => c.date && c.date < afterDate && String(c.file).includes('日记')).length
          oldTag = `（日记：最近 ${cfg.recentMonths} 个月${skipped ? `，跳过 ${skipped} 块` : ''}，要更早的带日期问）`
        }
        log('INFO', `memory_search "${args.query}" → ${results.length} 条${vecTag}${fallback ? '（兜底）' : ''}${nearAdded ? `（邻近 +${nearAdded}）` : ''}${stateAdded ? `（改口 +${stateAdded}）` : ''}${hopAdded ? `（二跳 +${hopAdded}）` : ''}${entityAdded ? `（实体 +${entityAdded}）` : ''}${graphAdded ? `（共现 +${graphAdded}）` : ''}${dateAdded ? `（日期 +${dateAdded}）` : ''}`)
        // 统一剔掉值为 undefined 的键：DSH 的 lossless JSON 校验不接受它，
        // 而这类键很容易在「加字段时忘了判空」的地方冒出来（这个坑踩过两次）。
        const cleanResults = results.map((r) => {
          for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k]
          delete r._rrf // 融合分是内部字段（MMR 用），不进工具返回值——schema 是 additionalProperties:false
          delete r._stateChain // 改口补捞标记：内部用，不进工具返回值
          delete r._vec // 向量分（pruneTail 用）：内部字段，不进返回值
          delete r._latest // 3.1 新旧成对标示：内部用，渲染后删
          delete r._superseded // 3.1 旧记录标记：内部用，渲染后删
          delete r.nearby // 邻近展开标记：内部用，不进工具返回值
          // 来源分级：复用检索阶段同一个提取（2026-12-01）
          const sp = speakerOf(r)
          if (sp) r.speaker = sp
          return r
        })
        // 日志：记录「最终送达模型」的块（命中≠注入≠使用，这里记的是注入）
        logSearch({
          query: String(args.query).slice(0, 60),
          top, n: results.length, vectorUsed, fallback, rebuilt,
          delivered: cleanResults.map((r) => `${String(r.file || '').split(/[\\/]/).pop()}:${r.line}`),
        })
        return {
          text: `检索「${args.query}」：${fallback ? '未找到可靠记忆' : results.length + ' 条'}` + vecTag + oldTag + (nearAdded ? `（邻近 +${nearAdded}）` : '') + (stateAdded ? `（改口 +${stateAdded}）` : '') + (hopAdded ? `（二跳 +${hopAdded}）` : '') + (entityAdded ? `（实体 +${entityAdded}）` : '') + (graphAdded ? `（共现 +${graphAdded}）` : '') + (dateAdded ? `（日期 +${dateAdded}）` : '') + (rebuilt ? '（索引刚重建）' : '') + '\n' + lines.join('\n') + caution,
          rebuilt,
          results: cleanResults,
        }
      },
    }))
    log('INFO', '已注册工具 memory_search')
  } catch (error) {
    log('WARN', '注册 memory_search 失败', error?.message ?? String(error))
  }

  // ── chat_search 工具：翻对话原文（不建常驻索引，现读现切）──────
  try {
    ctx.tools.register(defineTool({
      name: 'chat_search',
      description: '翻对话原文：按意思搜最近 N 天，返回消息段；认「昨天/上周」这类时间说法（memory_search 只搜记忆和日记）',
      parameters: {
        query: { type: 'string', required: true, description: '想找的话' },
        top: { type: 'number', description: '返回几条（默认 5）' },
        days: { type: 'number', description: '翻最近几天（默认 7）' },
        date: { type: 'string', description: '指定某天（YYYY-MM-DD）；带"昨天/前天"会自动认' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            results: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  file: { type: 'string' },
                  line: { type: 'number' },
                  text: { type: 'string' },
                  score: { type: 'number' },
                  hits: { type: 'number' },
                  why: { type: 'array', items: { type: 'string' } },
                  date: { type: 'string' },
                },
              },
            },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: value.text }]
        },
      },
      async execute(args, exec) {
        const q = String(args.query || '')
        const chatRoot = curChatRoot(exec?.agent?.session)
        const cur = curPersonaOf(exec?.agent?.session)
        const curWs = cur?.workspace || cfg.workspace
        const top = args.top ?? 5
        const days = Math.max(1, Math.min(30, Math.floor(Number(args.days ?? 7))))
        // 明确日期（参数或查询里的"昨天/前天"）→ 先按那天筛；否则按相关性
        const target = args.date ? String(args.date) : (resolveQueryDate(q) || null)
        let results = []
        let usedDate = null
        let relaxed = ''
        let fromLog = false
        if (target) {
          usedDate = target
          let chunks = readChatDay(curWs, target, chatRoot)
          // 对话记录是次日导出的：当天/刚聊过的在导出文件里没有，改读会话日志
          if (!chunks.length) {
            chunks = readChatDayFromLog(curWs, target)
            fromLog = chunks.length > 0
          }
          results = searchMemory({ chunks }, q, top)
          if (!results.length) {
            // 兜底别给空手：放宽到前后各一天再搜一次（用户可能记错了一天）
            const before = shiftDate(target, -1)
            const after = shiftDate(target, 1)
            results = searchMemory({ chunks: [...readChatDay(curWs, before, chatRoot), ...readChatDay(curWs, after, chatRoot)] }, q, top)
            if (results.length) relaxed = `（${target} 没命中，放宽到前后一天）`
          }
        } else {
          // 对话记录只从插件自己的目录读（chatDir = 记忆库/对话记录）；不再扫旧位置/多位置合并
          let chunks = readChatChunks(curWs, days, chatRoot)
          // 导出永远比今天慢一天：把今天的对话从会话日志补进来，否则"刚才说过的"搜不到
          const todayChunks = readChatDayFromLog(curWs, localDate())
          if (todayChunks.length) { chunks = [...chunks, ...todayChunks]; fromLog = true }
          results = searchMemory({ chunks }, q, top)
          // 同分时新的排前面（文件名里带日期）
          results.sort((a, b) => b.score - a.score || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0))
        }
        const scope = (usedDate ? `指定日期 ${usedDate}${relaxed}` : `最近 ${days} 天`) + (fromLog ? '，含会话日志' : '')
        const lines = results.length === 0
          ? [`没找到「${q}」——${usedDate ? '那天和前后一天都没有' : '范围内没有'}；换个说法，或把 days 放大再试。`]
          : results.map((r, i) => `${i + 1}. [${basename(r.file)}:${r.line}] ${r.text.slice(0, 400)}（${r.score}）`)
        log('INFO', `chat_search "${q}" ${usedDate ? 'date=' + usedDate : 'days=' + days}${relaxed ? '（放宽）' : ''} → ${results.length} 条`)
        // 跟 memory_search 一样的兜底：undefined 键会让工具的 JSON 校验失败
        const cleanChat = results.map((r) => {
          for (const k of Object.keys(r)) if (r[k] === undefined) delete r[k]
          return r
        })
        return { text: `对话原文检索「${q}」（${scope}）：${results.length} 条\n` + lines.join('\n'), results: cleanChat }
      },
    }))
    log('INFO', '已注册工具 chat_search')
  } catch (error) {
    log('WARN', '注册 chat_search 失败', error?.message ?? String(error))
  }

  // ── memory_touch 工具：只记"真的用上了"，不猜 ────────────
  // 旧版在 session/event 里拿用户消息自动搜、撞词就 +1——某个常用词会一次刷十几条，
  // 把"被叫名字"误当成"想起某件事"。词面判断不了意图，所以自动通道砍掉：
  // 由我在翻旧账、引用某段时手动标（输入 memory_search 结果的 file+line），一次 +1。
  try {
    ctx.tools.register(defineTool({
      name: 'memory_touch',
      description: '确认某条记忆被用上（回忆即加固）：引用后调一次，提及 +1',
      parameters: {
        file: { type: 'string', required: true, description: '记忆文件绝对路径' },
        line: { type: 'number', required: true, description: '行号（从 1 开始）' },
        note: { type: 'string', description: '可选：为什么用上' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            file: { type: 'string' },
            line: { type: 'number' },
            count: { type: 'number' },
          },
        },
        render(_args, value) {
          return [{ type: 'text', text: value.text }]
        },
      },
      async execute(args) {
        const lineNo = Math.floor(Number(args.line))
        if (!Number.isFinite(lineNo) || lineNo < 1) throw new Error('line 必须是 ≥1 的整数')
        if (!existsSync(args.file)) throw new Error('文件不存在：' + args.file)
        const lines = readFileSync(args.file, 'utf8').split('\n')
        if (lineNo > lines.length) throw new Error(`行号越界：${basename(args.file)} 只有 ${lines.length} 行`)
        const text = lines[lineNo - 1].trim()
        if (!text) throw new Error('该行是空行，不记')
        const mentions = loadMentions(MENTIONS_FILE)
        const key = mentionKey(args.file, text)
        const cur = mentions[key] ?? { count: 0, last: 0 }
        cur.count += 1
        cur.last = Date.now()
        mentions[key] = cur
        if (!saveMentions(MENTIONS_FILE, mentions)) {
          throw new Error('提及没写进去（_mentions.json），这次没记上')
        }
        log('INFO', `memory_touch ${basename(args.file)}:${lineNo} → 第 ${cur.count} 次` + (args.note ? `（${args.note}）` : ''))
        return {
          text: `已记一笔：${basename(args.file)}:${lineNo} 被用上第 ${cur.count} 次`,
          file: args.file,
          line: lineNo,
          count: cur.count,
        }
      },
    }))
    log('INFO', '已注册工具 memory_touch')
  } catch (error) {
    log('WARN', '注册 memory_touch 失败', error?.message ?? String(error))
  }

  // ── memory_save：结构化记忆统一写入（2026-12-07 加）──────────────
  // 只加这 1 个工具（不拆零碎工具）：slot=槽位.md（原地覆写/删除）、fact=事实行.md（replaces 旧状态覆盖）、
  // important=重要记忆.md。落盘即复用现有解析（parseFacts / 槽位扫描 / listRelations），下游零改动。
  try {
    ctx.tools.register(defineTool({
      name: 'memory_save',
      description: '结构化记忆统一写入（2026-12-07 加）：用户提到新偏好/雷区/勿提/进行中、事实改口或约定到期、或重要关系瞬间时调用。改口时传 replaces（旧「事实:ID」或旧行关键词），插件自动把旧行标〔状态:已取代〕再写新行（〔状态:现行〕）。只写这三类强结构条目：slot=槽位.md、fact=事实行.md、important=重要记忆.md；人设/规则走 persona_edit，日记照旧自由写。',
      parameters: {
        kind: { type: 'string', required: true, description: 'slot | fact | important' },
        text: { type: 'string', description: '正文（action=delete 时可省）' },
        action: { type: 'string', description: 'set | delete（默认 set；仅 slot）' },
        key: { type: 'string', description: 'slot 必填短键（如 忌口/当前项目），用于原地覆写/删行' },
        subkind: { type: 'string', description: 'slot 分类：偏好 | 勿提 | 进行中 | 到期（默认偏好）' },
        due: { type: 'string', description: '可选到期日 YYYY-MM-DD' },
        speaker: { type: 'string', description: 'fact 来源：用户 | AI | 共同（默认用户）' },
        precision: { type: 'string', description: 'fact 时间精度：精确 | 约略 | 待确认（默认精确）' },
        replaces: { type: 'string', description: 'fact 旧行定位：旧「事实:ID」或旧行关键词；旧行会自动标〔状态:已取代〕' },
        importance: { type: 'number', description: 'important 重要度 0-100（默认 70）' },
        who: { type: 'string', description: 'important 可选署名（单鱼不填）' },
        scope: { type: 'string', description: 'shared | persona（默认 shared；persona 写记忆库/<当前鱼>/，单鱼回退根目录）' },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            text: { type: 'string' },
            kind: { type: 'string' },
            file: { type: 'string' },
            line: { type: 'string' },
            skipped: { type: 'boolean' },
            replaced: { type: 'number' },
            deleted: { type: 'number' },
          },
        },
        render(_args, value) { return [{ type: 'text', text: value.text }] },
      },
      async execute(args, exec) {
        const cur = curPersonaOf(exec?.agent?.session)
        const kind = String(args.kind || '')
        const map = { slot: '15', fact: '14', important: '13' }
        if (!map[kind]) {
          return { text: 'kind 只能是 slot / fact / important', kind, file: '', line: '', skipped: false, replaced: 0, deleted: 0 }
        }
        const personaScope = String(args.scope || 'shared') === 'persona' && !!cur
        // 目标文件：persona 作用域写 记忆库/<id>/（不存在时由写入层 mkdir 新建）；shared 走根目录（旧序号名兜底）
        const file = resolvePersonaFile(map[kind], personaScope ? { ...cfg, memoryDir: join(cfg.memoryDir, cur.id) } : cfg)
        let r
        if (kind === 'slot') {
          r = writeSlot(file, { key: args.key, text: args.text, subkind: args.subkind, due: args.due, action: args.action })
        } else if (kind === 'fact') {
          r = writeFact(file, { text: args.text, date: localDate(), speaker: args.speaker, precision: args.precision, due: args.due, replaces: args.replaces })
        } else {
          r = writeImportant(file, { text: args.text, date: localDate(), importance: args.importance, who: args.who })
        }
        if (!r.ok) {
          log('WARN', `memory_save 失败：${r.reason}`)
          return { text: '保存失败：' + (r.reason || '未知'), kind, file: r.file || file, line: '', skipped: false, replaced: 0, deleted: r.deleted || 0 }
        }
        statusCacheClear() // 写后立刻刷状态卡缓存：下一轮对话就能看到
        const repN = typeof r.replaced === 'number' ? r.replaced : (r.replaced ? 1 : 0)
        const tag = r.skipped ? '（已存在，跳过）'
          : (kind === 'fact' && repN > 0) ? `（旧条已标已取代 ×${repN}）`
            : (kind === 'slot' && repN > 0) ? '（已覆写）'
              : (typeof r.deleted === 'number' ? `（删了 ${r.deleted} 行）` : '')
        log('INFO', `memory_save ${kind} → ${file}${r.line ? '：' + r.line.slice(0, 80) : ''}${tag}`)
        return {
          text: `已保存 ${kind === 'slot' ? '槽位' : kind === 'fact' ? '事实行' : '重要记忆'}${tag}：${file}`,
          kind,
          file,
          line: r.line || '',
          skipped: !!r.skipped,
          replaced: repN,
          deleted: r.deleted || 0,
        }
      },
    }))
    log('INFO', '已注册工具 memory_save')
  } catch (error) {
    log('WARN', '注册 memory_save 失败', error?.message ?? String(error))
  }

  // ── 面板 API（网页半边用）────────────────────────────
  // webServer 服务可能比插件晚就绪：用 ctx.inject 等它出现再注册（直接 ctx.get 会拿到 undefined）
  try {
    ctx.inject(['webServer'], (wctx) => {
      try {
        const webServer = wctx.webServer
        if (!webServer || typeof webServer.register !== 'function') {
          log('WARN', 'webServer 没有 register，面板 API 不可用')
          return
        }
        // 用 wctx.effect 包注册：热重载时旧路由自动注销，否则会 duplicate exact route。
        // 旧版本插件留下过没有 disposer 的路由，重启前可能仍占着路径——遇到重复就跳过、只记日志。
        const safeRegister = (route, label) => {
          try {
            wctx.effect(() => webServer.register(route), label)
          } catch (error) {
            log('WARN', `注册面板路由失败（可能旧实例残留，重启 DSH 后清）：${route.path} ${error?.message ?? error}`)
          }
        }
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/state',
          handler: (req, res) => {
            try {
              const today = localDate()
              const mentions = loadMentions(MENTIONS_FILE)
              const r = build()
              const relsApi = loadRelationsAll(cfg.memoryDir)
              const oldest = oldestRelation(cfg.memoryDir, today, relsApi)
              const hard = scanStale(cfg.memoryDir, today, cfg.staleDays, mentions, relsApi).stale
              const soft = scanStale(cfg.memoryDir, today, 30, mentions, relsApi).stale
              const nowMs = Date.now()
              const recencyOf = (last) => {
                const d = Math.max(0, (nowMs - (last || nowMs)) / 86400000)
                return d < 1 ? 1 : d < 7 ? 0.8 : d < 30 ? 0.5 : 0.2
              }
              const top = Object.entries(mentions)
                .map(([k, v]) => {
                  const [file, text] = k.split('::')
                  const last = Math.max(v.last || 0, v.lastSearch || 0)
                  const count = v.count || 0
                  // 自动信号（检索命中 lastSearch）为主；手标（count）做小幅加固，不喧宾夺主
                  const score = Math.round((recencyOf(last) + (count > 0 ? count * 0.05 : 0)) * 100) / 100
                  return { file, text, count, last, lastSearch: v.lastSearch || 0, score }
                })
                .filter((x) => x.count > 0 || x.lastSearch > 0) // 手标过的 + 检索命中过的都列
                .sort((a, b) => b.score - a.score)
                .slice(0, 12)
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({
                ok: true,
                version: PLUGIN_VERSION,
                today,
                diaryTotal: r.raw.diaries.total,
                workspaceMissing: !!r.raw.workspaceMissing,
                memoryKb: r.raw.sizeKb,
                backupsKb: r.raw.backupsKb,
                relations: relsApi.length,
                daysKnown: oldest ? oldest.days : null,
                firstSeen: oldest ? oldest.date : null,
                notes: scanNotes(cfg.memoryDir, 3, cfg.notesFile || '自己想的.md'),
                hard,
                soft,
                mentionsTop: top,
              }))
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: String(error) }))
            }
          },
        }, 'memory-keeper: /api/state')
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/search',
          handler: (req, res) => {
            try {
              const url = new URL(req.url, 'http://localhost')
              const q = url.searchParams.get('q') || ''
              const { index } = loadIndex(searchDirs)
              const results = q ? searchMemory(index, q, 8) : []
              const mentions = loadMentions(MENTIONS_FILE)
              const out = results.map(r => ({ ...r, mentions: mentions[mentionKey(r.file, r.text)]?.count ?? 0 }))
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: true, q, results: out }))
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: String(error) }))
            }
          },
        }, 'memory-keeper: /api/search')
        // 打开日记目录（固定路径，不接受参数——防误开别的目录）
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/open-diary',
          handler: (req, res) => {
            try {
              const dir = join(cfg.workspace, '日记')
              if (!existsSync(dir)) {
                res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
                res.end(JSON.stringify({ ok: false, error: '日记目录不存在：' + dir }))
                return
              }
              spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref()
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: true, dir }))
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: String(error) }))
            }
          },
        }, 'memory-keeper: /api/open-diary')
        // 重要的事：05 关系片段全清单 + 重要度，按重要度降序（面板子页用）
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/important',
          handler: (req, res) => {
            try {
              const today = localDate()
              const list = listRelations(cfg.memoryDir, today)
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: true, total: list.length, items: list }))
            } catch (error) {
              res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({ ok: false, error: String(error) }))
            }
          },
        }, 'memory-keeper: /api/important')
        // 返回层旋钮：GET 读当前值，POST 改（写独立 JSON，不碰 profile 配置）
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/tunables',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            if (req.method === 'GET') {
              const t = readTunables()
              return send(200, {
                ok: true,
                saved: t,
                effective: effectiveTun(),
                defaults: { contextLines: cfg.contextLines, resultChars: cfg.resultChars, chatExportDir: join(cfg.memoryDir, '对话记录') },
                chatDir: chatDir(),
                chatExportDir: chatDir(),
                file: TUNABLES_FILE,
              })
            }
            if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
            const chunks = []
            req.on('data', (c) => { chunks.push(Buffer.from(c)) })
            req.on('end', () => {
              try {
                const j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
                const patch = {}
                let movedChatFiles = 0
                // 服务端也要夹一遍：前端滑块能被绕过，别让一个 1e9 把上下文撑爆
                if (j.contextLines !== undefined) {
                  const n = Number(j.contextLines)
                  patch.contextLines = Number.isFinite(n) ? Math.min(5, Math.max(0, Math.round(n))) : 0
                }
                if (j.resultChars !== undefined) {
                  const n = Number(j.resultChars)
                  patch.resultChars = Number.isFinite(n) ? Math.min(2000, Math.max(80, Math.round(n))) : 400
                }
                if (j.chatExportDir !== undefined) {
                  let v = String(j.chatExportDir || '').trim()
                  v = v.replace(/^["']+|["']+$/g, '').trim() // Windows 右键「复制文件地址」自带首尾引号
                  if (v && !isAbsolute(v)) return send(400, { ok: false, error: '对话记录路径必须是绝对路径（如 D:\\DSH对话记录）' })
                  // 改位置时把整个对话记录目录搬过去（复制全部历史，不只改路径文本）
                  const oldDir = chatDir()
                  // 用户选的目录本身就叫「对话记录」时不再拼一层（防 D:\xx\对话记录\对话记录 套娃）
                  const newDir = v ? (basename(v) === '对话记录' ? v : join(v, '对话记录')) : join(cfg.memoryDir, '对话记录')
                  if (existsSync(oldDir)) {
                    const normPath = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
                    const o = normPath(oldDir)
                    const n = normPath(newDir)
                    if (o === n) {
                      // 同一目录（哪怕大小写/斜杠不同）：不迁移
                    } else if (n.startsWith(o + '/') || o.startsWith(n + '/')) {
                      return send(400, { ok: false, error: '不能选当前对话记录目录本身或其子目录（会导致无限套娃）' })
                    } else {
                      try {
                        const moved = copyDirTree(oldDir, newDir)
                        if (moved.failed > 0) {
                          log('WARN', `对话记录迁移部分失败：成功 ${moved.copied} / 失败 ${moved.failed}（配置未切换）`)
                          return send(400, { ok: false, error: `迁移失败 ${moved.failed} 个文件（成功 ${moved.copied} 个），已保留原配置不切换；请检查目标目录权限后重试` })
                        }
                        log('INFO', `对话记录迁移：${oldDir} → ${newDir}（复制 ${moved.copied} / 清理 ${moved.removed} 个文件${moved.skipped ? '，跳过：' + moved.skipped : ''}）`)
                        movedChatFiles = moved.copied
                      } catch (e) {
                        log('WARN', '对话记录迁移失败：' + (e?.message || e))
                        return send(400, { ok: false, error: '对话记录迁移失败：' + (e?.message || e) })
                      }
                    }
                  }
                  patch.chatExportDir = v // 空串 = 恢复默认（记忆库/对话记录）
                }
                if (j.autoExportChat !== undefined) patch.autoExportChat = !!j.autoExportChat
                if (j.exportMode !== undefined) {
                  const m = String(j.exportMode)
                  if (m !== 'all' && m !== 'selected' && m !== '') return send(400, { ok: false, error: 'exportMode 只能是 all / selected / 空' })
                  patch.exportMode = m
                }
                if (j.exportWorkspaces !== undefined && Array.isArray(j.exportWorkspaces)) {
                  patch.exportWorkspaces = j.exportWorkspaces.map((x) => String(x || '').trim()).filter(Boolean)
                }
                const saved = writeTunables(patch)
                lastAutoExportKey = '' // 导出设置变了：当天防重扫缓存作废，下次 build 按新设置补导
                log('INFO', `面板旋钮更新 ${JSON.stringify(patch)} → 生效 ${JSON.stringify(effectiveTun())}`)
                send(200, { ok: true, saved, effective: effectiveTun(), movedChatFiles, chatDir: chatDir() })
              } catch (error) {
                send(400, { ok: false, error: String(error) })
              }
            })
          },
        }, 'memory-keeper: /api/tunables')
        // 对话记录 Tab 数据（2026-12-06 加）：工作区识别 + 导出设置 + 最近归档
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/chats',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            if (req.method !== 'GET') return send(405, { ok: false, error: 'method not allowed' })
            try {
              const t = readTunables()
              let workspaces = []
              try {
                workspaces = scanWorkspaces().map((w) => {
                  const hit = personaList.find((p) => _normWs(p.workspace) === _normWs(w.cwd))
                  return { ...w, personaId: hit ? hit.id : '' }
                })
              } catch { /* ignore */ }
              const recent = []
              try {
                const root = chatDir()
                for (const d of readdirSync(root, { withFileTypes: true })) {
                  if (!d.isDirectory()) continue
                  // 旧平铺结构 root/YYYY-MM/（2026-12-06 前）：直接扫日期文件，标「历史(合并)」
                  if (/^\d{4}-\d{2}$/.test(d.name)) {
                    let files = []
                    try { files = readdirSync(join(root, d.name)) } catch { continue }
                    for (const f of files) {
                      const mm = f.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
                      if (!mm) continue
                      const st = statSync(join(root, d.name, f))
                      recent.push({ ws: '历史(合并)', date: mm[1], kb: Math.round((st.size / 1024) * 10) / 10, mtime: st.mtimeMs })
                    }
                    continue
                  }
                  const wsDir = join(root, d.name)
                  let months = []
                  try { months = readdirSync(wsDir, { withFileTypes: true }) } catch { continue }
                  for (const m of months) {
                    if (!m.isDirectory() || !/^\d{4}-\d{2}$/.test(m.name)) continue
                    let files = []
                    try { files = readdirSync(join(wsDir, m.name)) } catch { continue }
                    for (const f of files) {
                      const mm = f.match(/^(\d{4}-\d{2}-\d{2})\.md$/)
                      if (!mm) continue
                      const st = statSync(join(wsDir, m.name, f))
                      recent.push({ ws: d.name, date: mm[1], kb: Math.round((st.size / 1024) * 10) / 10, mtime: st.mtimeMs })
                    }
                  }
                }
                recent.sort((a, b) => b.date.localeCompare(a.date) || b.mtime - a.mtime)
              } catch { /* ignore */ }
              send(200, {
                ok: true,
                chatDir: chatDir(),
                autoExportChat: autoExportOn(),
                exportMode: String(t.exportMode || ''),
                exportWorkspaces: Array.isArray(t.exportWorkspaces) ? t.exportWorkspaces : [],
                effectiveWsList: exportWsList(),
                workspaces,
                recent: recent.slice(0, 15),
                personas: personaList.map((p) => ({ id: p.id, workspace: p.workspace })),
              })
            } catch (e) {
              send(500, { ok: false, error: String(e?.message || e) })
            }
          },
        }, 'memory-keeper: /api/chats')
        // 立即导出昨天（2026-12-06 加）：面板手动触发一次（改完设置马上验货）
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/export-yesterday',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
            try {
              const y = localDate(Date.now() - DAY)
              const r = exportChatDay({ ws: cfg.workspace, day: y, wsList: exportWsList(), outRoot: chatDir() })
              lastAutoExportKey = ''
              log('INFO', `面板手动导出 ${y}：${r.ok ? 'ok' : r.reason}${r.paths ? '（' + r.paths.length + ' 个文件）' : ''}`)
              send(200, { ok: true, day: y, result: r })
            } catch (e) {
              send(500, { ok: false, error: String(e?.message || e) })
            }
          },
        }, 'memory-keeper: /api/export-yesterday')
        // 选择文件夹（2026-12-05 加）：服务端起 Windows 原生 FolderBrowserDialog（需要 STA），
        // 让用户在面板里点一下就能选对话记录保存位置，不用手输路径。
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/pick-dir',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
            if (process.platform !== 'win32') return send(400, { ok: false, error: '文件夹选择框仅支持 Windows（其他系统请手动填写路径）' })
            try {
              const ps = spawn('powershell.exe', [
                '-NoProfile', '-STA', '-Command',
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = '选择对话记录保存位置'; $f.ShowNewFolderButton = $true; if ($f.ShowDialog() -eq 'OK') { Write-Output $f.SelectedPath } else { Write-Output '' }",
              ], { windowsHide: true })
              const chunks = []
              ps.stdout.on('data', (d) => { chunks.push(Buffer.from(d)) })
              ps.stderr.on('data', () => { /* 忽略 */ })
              const timer = setTimeout(() => { try { ps.kill() } catch { /* ignore */ } }, 120000)
              ps.on('close', () => { clearTimeout(timer); send(200, { ok: true, path: Buffer.concat(chunks).toString('utf8').trim() }) })
              ps.on('error', (e) => { clearTimeout(timer); send(500, { ok: false, error: String(e?.message || e) }) })
            } catch (e) {
              send(500, { ok: false, error: String(e?.message || e) })
            }
          },
        }, 'memory-keeper: /api/pick-dir')
        // 打开目录（2026-12-05 加）：在资源管理器里打开当前对话记录目录（目录不存在就先建）
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/open-dir',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
            if (process.platform !== 'win32') return send(400, { ok: false, error: '打开目录仅支持 Windows（其他系统请手动打开路径）' })
            const dir = chatDir()
            try {
              mkdirSync(dir, { recursive: true })
              spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' }).unref()
              send(200, { ok: true, path: dir })
            } catch (e) {
              send(500, { ok: false, error: String(e?.message || e) })
            }
          },
        }, 'memory-keeper: /api/open-dir')
        // Qwen 配置（2026-11-11）：面板里填 key + 开关，存独立 JSON、立刻生效。
        // GET 不回显完整 key，只给掩码；POST 里 key 为空字符串 = 清除。
        safeRegister({
          kind: 'exact',
          path: '/memory-keeper/api/qwen',
          handler: (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify(obj))
            }
            const mask = (k) => (k ? k.slice(0, 6) + '…' + k.slice(-4) : '')
            const snap = () => {
              const q = qwenCfg()
              return { ok: true, enabled: q.enabled, hasKey: !!q.apiKey, keyMasked: mask(q.apiKey), embedding: q.embedding, rerank: q.rerank }
            }
            if (req.method === 'GET') return send(200, snap())
            if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
            const chunks = []
            req.on('data', (c) => { chunks.push(Buffer.from(c)) })
            req.on('end', () => {
              try {
                const j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
                const patch = {}
                let keyChanged = ''
                if (j.action === 'delete') {
                  // 删 key：连本地文件一起删，并关掉 Qwen（没有 key 开着也没用）
                  deleteQwenKey()
                  patch.qwenEnabled = false
                  keyChanged = 'deleted'
                } else if (j.qwenApiKey !== undefined) {
                  const k = String(j.qwenApiKey || '').trim()
                  if (k) { writeQwenKey(k); keyChanged = 'saved' }
                  else { deleteQwenKey(); keyChanged = 'deleted' }
                }
                if (j.qwenEnabled !== undefined) patch.qwenEnabled = !!j.qwenEnabled
                if (j.qwenEmbedding !== undefined) patch.qwenEmbedding = !!j.qwenEmbedding
                if (j.qwenRerank !== undefined) patch.qwenRerank = !!j.qwenRerank
                if (j.qwenDimensions !== undefined) {
                  const n = Number(j.qwenDimensions)
                  patch.qwenDimensions = Number.isFinite(n) ? Math.min(4096, Math.max(256, Math.round(n))) : 1024
                }
                if (Object.keys(patch).length) writeTunables(patch)
                const q = qwenCfg()
                log('INFO', `Qwen 配置更新 key=${keyChanged || 'unchanged'} enabled=${q.enabled} hasKey=${!!q.apiKey}`)
                send(200, snap())
              } catch (error) {
                send(400, { ok: false, error: String(error) })
              }
            })
          },
        }, 'memory-keeper: /api/qwen')
        log('INFO', '已注册面板 API：/memory-keeper/api/*')
      } catch (error) {
        log('WARN', '注册面板 API 失败', error?.message ?? String(error))
      }
    })
  } catch (error) {
    log('WARN', '注入 webServer 失败', error?.message ?? String(error))
  }

  // ── system prompt：记忆状态卡 + 压缩前原文补记 ──────────
  // text 用函数而不是字符串：每次组装 system prompt 时现算（学 dsh-world），
  // 这样不用定时器、不用重启，也不依赖"压缩事件正好在插件活着的时候发生"。
  // 状态卡有 1 分钟缓存——build() 会扫目录，不能每轮都跑。
  try {
    ctx.inject(['systemPrompt'], (sctx) => {
      const cachedMap = new Map() // 多鱼（2026-12-06）：状态卡缓存按 cur.id 分桶
      statusCacheClear = () => { cachedMap.clear() }
      const ttl = Math.max(1, cfg.refreshMinutes) * 60000
      const statusText = (context) => {
        const cur = curPersonaOf(context?.agent?.session)
        const key = cur?.id || '_default'
        const cached = cachedMap.get(key) || { text: '', at: 0 }
        const now = Date.now()
        if (cached.text && now - cached.at < ttl) return cached.text
        try {
          const today = localDate()
          let flowDate = ''
          try { flowDate = JSON.parse(readFileSync(FLOW_FILE, 'utf8')).date || '' } catch { flowDate = '' }
          const firstOfDay = flowDate !== today
          const st = build({ dailyFlow: firstOfDay, personaId: cur?.id, chatRoot: cur ? join(chatDir(), _slugOfWs(cur.workspace)) : chatDir() })
          cachedMap.set(key, { text: st.text, at: now })
          // 只有真正把 state 返回给 system prompt 时才标记「已提醒」；
          // 构建中断（异常）不会走到这里，避免「没进提示词却被记作已提醒」。
          markNotified(cfg.memoryDir, st.raw && st.raw.factNotifIds, today)
          // 今天到期：只有真正注入 system prompt 后才落盘标记（防面板/check 提前误记）
          if (st.raw && st.raw.dueRemindToday) {
            try {
              const p = join(cfg.memoryDir, '_due_reminded.json')
              let m = {}
              try { m = JSON.parse(readFileSync(p, 'utf8')) || {} } catch { /* ignore */ }
              m[today] = true
              writeFileSync(p, JSON.stringify(m), 'utf8')
            } catch { /* ignore */ }
          }
          // 每日流程每天只给一次：日期落盘，当天其余时间不再拼进卡里
          if (firstOfDay) {
            try { writeFileSync(FLOW_FILE, JSON.stringify({ date: today }, null, 1), 'utf8') } catch { /* ignore */ }
          }
        } catch { /* 保留上一次的值 */ }
        return (cachedMap.get(key) || cached).text
      }
      sctx.effect(() => {
        const dispose = sctx.systemPrompt.section({
          name: 'memory-keeper:status',
          order: 490,
          interpolate: false,
          text: (context) => statusText(context),
        })
        // 补原文：读 4KB 的缓存文件，比状态卡还轻，可以每轮现读；
        // 内容为空就返回空串（section 不显示）。
        // order 故意排在状态卡**前面**（480 < 490）：它在两次压缩之间完全不变，
        // 稳定内容放前面才能进缓存前缀；而压缩那一刻它跟着变，正好搭上"上下文本来就要全重建"的便车。
        const recallText = (context) => {
          if (!cfg.compressRecallEnabled) return ''
          try { return recallBlock(loadRecall(recallFileFor(curPersonaOf(context?.agent?.session)))) } catch { return '' }
        }
        const recallDispose = sctx.systemPrompt.section({
          name: 'memory-keeper:compress-recall',
          order: 480,
          interpolate: false,
          text: (context) => recallText(context),
        })
        return () => { dispose(); recallDispose() }
      }, 'memory-keeper: 记忆状态卡')
      log('INFO', '已注入 system prompt 补原文(480) + 状态卡(490)')
    })
  } catch (error) {
    log('WARN', '注入状态卡失败', error?.message ?? String(error))
  }

  return () => log('INFO', 'memory-keeper 卸载')
}
