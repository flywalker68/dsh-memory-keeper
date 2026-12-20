// dsh-memory-keeper 单元测试：状态计算 + 人设备份写入
// 跑法：node test.js

import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  localDate, dayShift, scanDiaries, dirSizeKb, parseSchedule,
  scanStale, buildStatus, backupAndWrite, scanFactConflicts, scanNotes, oldestRelation,
  pruneBackups, parseRelations, parseFacts, scanDueToday, listRelations, loadRelationsAll, extractWho, markNotified, hasActionParen,
} from './lib/state.js'
import { grams, buildIndex, searchMemory, loadOrBuild, bumpMentions, mentionCount, mentionKey, bumpByUserText, chatChunks, readChatChunks, markSeen, resolveQueryDate, readChatDay, shiftDate, eligibleChunks, enrichResults, formatResultLines, lineDate, lineAllowed, clampTunables, rrfMerge, entityOfChunk, dateFetch, markTopicFreshness, annotateRelativeDates, clipAroundHit, weekdayOf, demoteSuperseded, residualMerge, sectionOf, whoOf } from './lib/search.js'
import { exportChatDay, copyDirTree, scanWorkspaces } from './lib/export-chat.js'
import { loadOrBuildSqlite } from './lib/sqlite-index.js'
import { writeSlot, writeFact, writeImportant } from './lib/write.js'
import { safeSlice, clipSentenceSafe, isSentEnd } from './lib/text.js'
import { cos, chunkKey, ensureChunkVectors, loadVectorCache, vectorStatus, __setVectorStateForTest } from './lib/embedding.js'
import { warnOnce, clearWarn, clearWarnPrefix, errorCodeOf, errorTypeOf, resetWarn } from './lib/warn.js'
import { apply } from './lib/index.js'

const makeCfg = () => {
  const root = mkdtempSync(join(tmpdir(), 'mk-'))
  const workspace = join(root, 'ws')
  const memoryDir = join(root, 'memory')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(memoryDir, { recursive: true })
  return { root, workspace, memoryDir, agentsFile: join(root, 'AGENTS.md'), staleDays: 90 }
}
const clean = (cfg) => rmSync(cfg.root, { recursive: true, force: true })

test('localDate 是 YYYY-MM-DD 格式', () => {
  assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/)
})

test('dayShift 前进一天（含跨月）', () => {
  assert.equal(dayShift('2026-10-31', 1), '2026-11-01')
  assert.equal(dayShift('2026-11-01', -1), '2026-10-31')
})

test('scanDiaries 找到今天/最近篇', () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '日记', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-26.md'), 'x')
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-27.md'), 'y')
    const r = scanDiaries(cfg.workspace, '2026-10-27')
    assert.equal(r.total, 2)
    assert.equal(r.latest, '2026-10-27')
    assert.equal(r.hasToday, true)
    assert.deepEqual(r.recent, ['2026-10-27', '2026-10-26'])
  } finally { clean(cfg) }
})

test('dirSizeKb 统计文件大小', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, 'a.md'), 'x'.repeat(2048))
    const kb = dirSizeKb(cfg.memoryDir)
    assert.ok(kb >= 2 && kb <= 2.1, `got ${kb}`)
  } finally { clean(cfg) }
})

test('parseSchedule 命中今天/明天', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '07-日程.md'), [
      '# 日程',
      '- 2026-10-27 下午 体检',
      '- 2026-10-28 上午 上课',
      '- 2026-11-01 约人',
    ].join('\n'))
    const r = parseSchedule(cfg.memoryDir, '2026-10-27', '2026-10-28')
    assert.equal(r.today.length, 1)
    assert.ok(r.today[0].includes('体检'))
    assert.ok(r.tomorrow[0].includes('上课'))
  } finally { clean(cfg) }
})


test('parseRelations 两种写法都认（- **日期** · 正文 / - **日期 · 标题**：正文）', () => {
  const list = parseRelations([
    '- **2026-10-17** · 第一种写法',
    '- **2026-10-29 · 他道歉了**：第二种写法',
    '- 普通行不算',
    '## 标题也不算',
  ].join('\n'))
  assert.equal(list.length, 2)
  assert.equal(list[0].date, '2026-10-17')
  assert.equal(list[1].date, '2026-10-29')
  assert.ok(list[1].body.includes('他道歉了'))
  assert.ok(list[1].body.includes('第二种写法'))
})

test('scanStale 半衰期只报不删', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '## 关系片段',
      '- **2026-10-26** · 最近的事',
      '- **2025-01-01** · 很久以前的事',
      '- **2026-10-27 20:10** · 带时间的当前状态（不算片段）',
    ].join('\n'))
    const r = scanStale(cfg.memoryDir, '2026-10-27', 90)
    assert.equal(r.total, 2)
    assert.equal(r.stale.length, 1)
    assert.equal(r.stale[0].date, '2025-01-01')
  } finally { clean(cfg) }
})

test('scanStale 重要度 ≥60 的片段永不降权', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '## 关系片段',
      '- **2025-01-01** · 很重要的约定〔重要度 90〕',
      '- **2025-01-02** · 一般的事〔重要度 40〕',
      '- **2025-01-03** · 没标分数的事',
    ].join('\n'))
    const r = scanStale(cfg.memoryDir, '2026-10-27', 90)
    assert.equal(r.total, 3)
    assert.equal(r.stale.length, 2) // 90 那条被保护，40 和默认 50 的进候选
    assert.ok(!r.stale.some((x) => x.weight >= 60))
  } finally { clean(cfg) }
})

test('buildStatus 生成状态卡文本', () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '日记', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-26.md'), 'x')
    const r = buildStatus({
      today: '2026-10-27', tomorrow: '2026-10-28',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('记忆状态'))
    assert.ok(r.text.includes('昨天 2026-10-26 已写'))
    // 体积是体检指标：没到精简线（200 KB）时**不出现**，免得每次写文件都让 system prompt 前缀变一次
    assert.ok(!r.text.includes('memory：'))
    assert.equal(r.raw.sizeKb >= 0, true) // 数字本身仍然算着，memory_check 能查
  } finally { clean(cfg) }
})

test('buildStatus 正文跨过 200 KB 才提示 memory', () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '日记', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-26.md'), 'x')
    writeFileSync(join(cfg.memoryDir, 'big.md'), 'x'.repeat(201 * 1024))
    const r = buildStatus({
      today: '2026-10-27', tomorrow: '2026-10-28',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('memory：正文'))
    assert.ok(r.text.includes('到精简线'))
  } finally { clean(cfg) }
})

test('buildStatus 昨天日记缺时报待办（记忆整理）', () => {
  const cfg = makeCfg()
  try {
    // 先放一篇旧日记，避免走「空库」引导分支
    mkdirSync(join(cfg.workspace, '日记', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-20.md'), '## 甲\n旧日记\n')
    const r = buildStatus({
      today: '2026-10-27', tomorrow: '2026-10-28',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('待办（记忆整理）'))
    assert.ok(r.text.includes('通读昨天的对话'))
    assert.ok(r.text.includes('收进「重要记忆.md」'))
    assert.ok(!r.text.includes('每日流程'))
  } finally { clean(cfg) }
})

test('buildStatus 空库给起点引导，每日流程只在 dailyFlow 时出现', () => {
  const cfg = makeCfg()
  try {
    const base = {
      today: '2026-10-27', tomorrow: '2026-10-28',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    }
    const first = buildStatus({ ...base, dailyFlow: true })
    assert.ok(first.text.includes('记忆库还是新的'))
    assert.ok(first.text.includes('每日流程'))
    assert.ok(first.text.includes('进行中.md'))
    const again = buildStatus({ ...base, dailyFlow: false })
    assert.ok(again.text.includes('记忆库还是新的'))
    assert.ok(!again.text.includes('每日流程'))
  } finally { clean(cfg) }
})

test('buildStatus 昨天日记完整时不报对话未导出', () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '日记', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-10', '2026-10-26.md'), '## 甲\n有内容\n\n## 乙\n也有内容\n')
    const r = buildStatus({
      today: '2026-10-27', tomorrow: '2026-10-28',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(!r.text.includes('待办（记忆整理）'))
    assert.ok(r.text.includes('昨天 2026-10-26 已写'))
  } finally { clean(cfg) }
})

test('backupAndWrite replace：备份 + 写入 + 变更日志', () => {
  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, '05-自我.md')
    writeFileSync(file, '原来的人设\n第二行\n')
    const r = backupAndWrite({
      file, mode: 'replace', oldText: '原来的人设', newText: '新的人设', reason: '测试', cfg,
    })
    assert.equal(readFileSync(file, 'utf8'), '新的人设\n第二行\n')
    assert.ok(existsSync(r.backup))
    assert.ok(readFileSync(r.backup, 'utf8').includes('原来的人设'))
    assert.ok(readFileSync(join(cfg.memoryDir, '_backups', '_persona-changelog.md'), 'utf8').includes('测试'))
  } finally { clean(cfg) }
})

test('backupAndWrite replace：oldText 不唯一要报错', () => {
  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, '05-自我.md')
    writeFileSync(file, '同一句\n同一句\n')
    assert.throws(() => backupAndWrite({
      file, mode: 'replace', oldText: '同一句', newText: '改', cfg,
    }), /不唯一/)
  } finally { clean(cfg) }
})

test('backupAndWrite append：追加到末尾', () => {
  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, '08-手札.md')
    writeFileSync(file, '头\n')
    backupAndWrite({ file, mode: 'append', newText: '- 新的一条', cfg })
    assert.ok(readFileSync(file, 'utf8').endsWith('- 新的一条\n'))
  } finally { clean(cfg) }
})

test('scanFactConflicts 发现同一主题出现多条', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '- **2026-10-27** · 称呼：甲',
      '- **2026-10-28** · 称呼：乙',
      '- **2026-10-28** · 别的事',
    ].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    const c = r.find(x => x.topic === '称呼')
    assert.ok(c, '应该报称呼冲突')
    assert.equal(c.count, 2)
  } finally { clean(cfg) }
})

test('scanFactConflicts 已标「已被取代」的旧条不算', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '- **2026-10-27** · 称呼：甲（已被取代）',
      '- **2026-10-28** · 称呼：乙',
    ].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    assert.equal(r.find(x => x.topic === '称呼'), undefined)
  } finally { clean(cfg) }
})

test('scanFactConflicts 无日期的普通行不算', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '- 称呼：用户',
      '- 称呼：他',
    ].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    assert.equal(r.length, 0)
  } finally { clean(cfg) }
})

test('scanFactConflicts 不同主题各自计数', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '- **2026-10-27** · 称呼：甲',
      '- **2026-10-28** · 称呼：乙',
      '- **2026-10-28** · 作息：早睡',
      '- **2026-10-27** · 作息：熬夜',
    ].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    assert.equal(r.find(x => x.topic === '称呼').count, 2)
    assert.equal(r.find(x => x.topic === '作息').count, 2)
  } finally { clean(cfg) }
})

test('scanFactConflicts 文件不存在不崩', () => {
  const cfg = makeCfg()
  try {
    assert.doesNotThrow(() => scanFactConflicts(cfg.memoryDir))
    assert.equal(scanFactConflicts(cfg.memoryDir).length, 0)
  } finally { clean(cfg) }
})

test('scanFactConflicts 带时间的日期也认', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '01-用户画像.md'), [
      '- **2026-10-27 20:10** · 称呼：用户',
      '- **2026-10-28 09:00** · 称呼：用户（新写法）',
    ].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    assert.ok(r.find(x => x.topic === '称呼'))
  } finally { clean(cfg) }
})

test('scanFactConflicts 跨文件不合并、各自报', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), ['- **2026-10-28** · 称呼：乙'].join('\n'))
    writeFileSync(join(cfg.memoryDir, '01-用户画像.md'), ['- **2026-10-27** · 称呼：甲'].join('\n'))
    const r = scanFactConflicts(cfg.memoryDir)
    assert.equal(r.length, 0)
  } finally { clean(cfg) }
})

test('scanNotes 取最后三条', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '11-自己想的.md'), [
      '# 我自己想的',
      '- 第一条',
      '- 第二条',
      '- 第三条',
      '- 第四条',
    ].join('\n'))
    const notes = scanNotes(cfg.memoryDir, 3)
    assert.deepEqual(notes, ['第二条', '第三条', '第四条'])
  } finally { clean(cfg) }
})

test('buildStatus 有冲突时出现事实检查行', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '- **2026-10-27** · 称呼：甲',
      '- **2026-10-28** · 称呼：乙',
    ].join('\n'))
    const r = buildStatus({
      today: '2026-10-28', tomorrow: '2026-10-29',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('事实检查'), r.text)
    assert.ok(r.text.includes('称呼'))
  } finally { clean(cfg) }
})

test('oldestRelation 取最早一条和认识天数', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '- **2026-10-24** · 用户把本子交给助手的那天',
      '- **2026-10-17** · 用户指定自称"助手"的那天',
      '- **2026-10-21** · 改交接文档被纠正',
    ].join('\n'))
    const r = oldestRelation(cfg.memoryDir, '2026-10-28')
    assert.equal(r.date, '2026-10-17')
    assert.equal(r.days, 11)
    assert.ok(r.line.includes('自称'))
  } finally { clean(cfg) }
})

test('oldestRelation 没有片段返回 null', () => {
  const cfg = makeCfg()
  try {
    assert.equal(oldestRelation(cfg.memoryDir, '2026-10-28'), null)
  } finally { clean(cfg) }
})

test('buildStatus 正文到 200 KB 提示精简', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, 'big.md'), 'x'.repeat(210 * 1024))
    const r = buildStatus({
      today: '2026-10-28', tomorrow: '2026-10-29',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('正文到精简线'), r.text)
  } finally { clean(cfg) }
})

test('buildStatus 备份堆积 ≥300 KB 提示归档', () => {
  const cfg = makeCfg()
  try {
    const bak = join(cfg.memoryDir, '_backups')
    mkdirSync(bak, { recursive: true })
    writeFileSync(join(bak, '05-自我.md.202610281200-自己改.md'), 'x'.repeat(310 * 1024))
    writeFileSync(join(cfg.memoryDir, '01-用户画像.md'), '- 小文件')
    const r = buildStatus({
      today: '2026-10-28', tomorrow: '2026-10-29',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('该归档了'), r.text)
    assert.ok(r.text.includes('正文'), r.text)
  } finally { clean(cfg) }
})

test('buildStatus 30 天软线报遗忘候选（90 天硬线未触发）', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '- **2026-09-20** · 很久以前的事',
      '- **2026-10-27** · 最近的事',
    ].join('\n'))
    const r = buildStatus({
      today: '2026-10-28', tomorrow: '2026-10-29',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('遗忘候选'), r.text)
    assert.ok(!r.text.includes('半衰期：'), r.text)
  } finally { clean(cfg) }
})

test('buildStatus 90 天硬线优先于软线', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '- **2026-05-01** · 更老的事',
      '- **2026-09-20** · 30 天外的事',
    ].join('\n'))
    const r = buildStatus({
      today: '2026-10-28', tomorrow: '2026-10-29',
      workspace: cfg.workspace, memoryDir: cfg.memoryDir, staleDays: 90,
    })
    assert.ok(r.text.includes('半衰期：'), r.text)
    assert.ok(!r.text.includes('遗忘候选'), r.text)
  } finally { clean(cfg) }
})

test('grams 拆中文 bigram 和英文词', () => {
  const g = grams('搬家 QQ 桥')
  assert.ok(g.has('搬家'))
  assert.ok(g.has('qq'))
})

test('chatChunks 按消息头切块', () => {
  const text = [
    '# 对话',
    '**10:00 [用户]**',
    '你好呀',
    '**10:01 [我]**',
    '在呢在呢',
  ].join('\n')
  const chunks = chatChunks('/x/2026-10-28.md', text)
  assert.equal(chunks.length, 2)
  assert.ok(chunks[0].text.includes('你好呀'))
  assert.equal(chunks[0].line, 2)
  assert.ok(chunks[1].text.includes('在呢在呢'))
})

test('readChatChunks 只读最近 N 天', () => {
  const cfg = makeCfg()
  try {
    // 用相对日期，别写死——原来写 2026-10-28，等到「最近 7 天」滑过去就被过滤掉了
    const d = new Date(Date.now() - 3 * 86400000)
    const recent = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const dir = join(cfg.workspace, '对话记录', recent.slice(0, 7))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, `${recent}.md`), '**10:00 [用户]**\n旧事原文')
    writeFileSync(join(dir, '2026-09-01.md'), '**10:00 [用户]**\n很早的事')
    const chunks = readChatChunks(cfg.workspace, 7)
    assert.equal(chunks.length, 1)
    assert.ok(chunks[0].text.includes('旧事原文'))
  } finally { clean(cfg) }
})

test('buildIndex 扫 md、过滤标题短行，跳过 _backups', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), [
      '# 标题不索引',
      '这是一段足够长的正文，值得被索引。',
      '短',
      '> 引言也不索引',
    ].join('\n'))
    mkdirSync(join(cfg.memoryDir, '_backups'), { recursive: true })
    writeFileSync(join(cfg.memoryDir, '_backups', 'old.md'), '备份文件不应该被索引到。')
    const idx = buildIndex([cfg.memoryDir])
    assert.equal(idx.chunks.length, 1)
    assert.ok(idx.chunks[0].text.includes('足够长'))
  } finally { clean(cfg) }
})

test('searchMemory 命中并排序、钩子加权', () => {
  const index = {
    chunks: [
      { file: 'a.md', line: 1, text: '〔钩子：搬家、西安、擀面皮〕' },
      { file: 'b.md', line: 2, text: '中午搬家，XRH66 那套拆了。' },
      { file: 'c.md', line: 3, text: '今天天气不错。' },
    ],
  }
  const r = searchMemory(index, '搬家', 5)
  assert.equal(r.length, 2)
  assert.equal(r[0].file, 'a.md')
  assert.ok(r[0].score > r[1].score)
})

test('loadOrBuild 写入索引并能复用', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '05-自我.md'), '这是一段足够长的正文，值得索引。')
    const idxPath = join(cfg.root, 'idx.json')
    const first = loadOrBuild([cfg.memoryDir], idxPath)
    assert.equal(first.rebuilt, true)
    const second = loadOrBuild([cfg.memoryDir], idxPath)
    assert.equal(second.rebuilt, false)
  } finally { clean(cfg) }
})

test('bumpMentions 累计提及次数', () => {
  const data = {}
  const r = [{ file: 'a.md', text: '搬家那天拆了 XRH66' }]
  bumpMentions(data, r)
  bumpMentions(data, r)
  assert.equal(mentionCount(data, 'a.md', '搬家那天拆了 XRH66'), 2)
})

test('scanStale 跳过被反复提及的片段', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '- **2026-05-01** · 被提过很多次的事',
      '- **2026-05-02** · 没人提的事',
    ].join('\n'))
    const file = join(cfg.memoryDir, '13-重要记忆.md')
    const mentions = {}
    // key 用整行原文（与 memory_search 索引块一致，见 scanStale 注释）
    for (let i = 0; i < 3; i++) bumpMentions(mentions, [{ file, text: '- **2026-05-01** · 被提过很多次的事' }])
    const r = scanStale(cfg.memoryDir, '2026-10-28', 90, mentions)
    assert.equal(r.stale.length, 1)
    assert.ok(r.stale[0].line.includes('没人提'))
  } finally { clean(cfg) }
})

test('bumpByUserText 只在用户消息共享 ≥2 个词时 +1', () => {
  const mentions = {}
  const text = '搬家那天拆了 XRH66 那套'
  bumpMentions(mentions, [{ file: 'a.md', text }])
  const before = mentionCount(mentions, 'a.md', text)
  // 像用户真说到："你上次搬家拆了很多东西吧"（共享 搬家/拆了 等）
  bumpByUserText(mentions, '你上次搬家拆了很多东西吧')
  assert.equal(mentionCount(mentions, 'a.md', text), before + 1)
  // 只提一个词（两个字）→ 不算有效提及
  const mid = mentionCount(mentions, 'a.md', text)
  bumpByUserText(mentions, '搬家')
  assert.equal(mentionCount(mentions, 'a.md', text), mid)
  // 完全无关 → 不动
  bumpByUserText(mentions, '今天天气不错')
  assert.equal(mentionCount(mentions, 'a.md', text), mid)
})

test('pruneBackups 只留最近 keep 份，旧的移 archive/backups', () => {
  const cfg = makeCfg()
  try {
    const bak = join(cfg.memoryDir, '_backups')
    mkdirSync(bak, { recursive: true })
    const base = '05-自我.md'
    for (const t of ['202610281000', '202610281100', '202610281200', '202610281300']) {
      writeFileSync(join(bak, `${base}.${t}-自己改.md`), 'x')
    }
    const archive = join(cfg.memoryDir, 'archive', 'backups')
    const moved = pruneBackups(bak, base, 2, archive)
    assert.equal(moved.length, 2)
    assert.ok(existsSync(join(archive, `${base}.202610281000-自己改.md`)))
    assert.ok(existsSync(join(archive, `${base}.202610281100-自己改.md`)))
    assert.ok(!existsSync(join(bak, `${base}.202610281000-自己改.md`)))
    assert.ok(existsSync(join(bak, `${base}.202610281300-自己改.md`)))
  } finally { clean(cfg) }
})


test('scanStale 最近被搜索命中过的片段也不报', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '13-重要记忆.md'), [
      '- **2026-05-01** · 最近搜索命中过的事',
      '- **2026-05-02** · 没人搜的事',
    ].join('\n'))
    const file = join(cfg.memoryDir, '13-重要记忆.md')
    const mentions = {}
    markSeen(mentions, [{ file, text: '- **2026-05-01** · 最近搜索命中过的事' }])
    const r = scanStale(cfg.memoryDir, '2026-10-28', 90, mentions)
    assert.equal(r.stale.length, 1)
    assert.ok(r.stale[0].line.includes('没人搜'))
  } finally { clean(cfg) }
})

test('resolveQueryDate 认日期指向', () => {
  assert.equal(resolveQueryDate('昨晚吃了什么', '2026-10-31'), '2026-10-30')
  assert.equal(resolveQueryDate('前天的事', '2026-10-31'), '2026-10-29')
  assert.equal(resolveQueryDate('大前天', '2026-10-31'), '2026-10-28')
  assert.equal(resolveQueryDate('2026-10-30 说了啥'), '2026-10-30')
  assert.equal(resolveQueryDate('10月30号', '2026-10-31'), '2026-10-30')
  assert.equal(resolveQueryDate('随便聊聊'), null)
})

test('readChatDay 只读指定那天，shiftDate 跨月正确', () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '对话记录', '2026-10'), { recursive: true })
    writeFileSync(join(cfg.workspace, '对话记录', '2026-10', '2026-10-30.md'), '**09:00 [用户]**\n早吃了 滑蛋饭\n')
    const chunks = readChatDay(cfg.workspace, '2026-10-30')
    assert.equal(chunks.length, 1)
    assert.ok(chunks[0].text.includes('滑蛋饭'))
    assert.equal(readChatDay(cfg.workspace, '2026-10-29').length, 0)
    assert.equal(shiftDate('2026-11-01', -1), '2026-10-31')
    assert.equal(shiftDate('2026-10-31', 1), '2026-11-01')
  } finally { clean(cfg) }
})

test('mentionKey 超长文本在标点处截断，不切半个词', () => {
  const long = '还有 10-20 那条——他说那是他真正意义上的第一条鱼。助手不拿它当模板，但当故事读。'
  const k = mentionKey('x.md', long)
  assert.ok(k.endsWith('…'))
  assert.ok(k.includes('第一条鱼。'))
  assert.ok(!k.endsWith('人…'))
})

test('单块记忆库也能搜出来（IDF 下限）', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '记忆.md'), '- 用户喜欢喝无糖美式，下午三点后不碰咖啡\n')
    const index = buildIndex([cfg.memoryDir])
    assert.equal(index.chunks.length, 1)
    const r = searchMemory(index, '无糖美式', 5)
    assert.ok(r.length >= 1, '单块库应该能搜到，不该返回空')
  } finally { clean(cfg) }
})

test('beforeDate 过滤掉未来的块（词面路径）', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '记忆.md'),
      '- **2026-10-01** · 项目代号蓝鲸在码头\n- **2026-12-01** · 项目代号蓝鲸在仓库\n')
    const index = buildIndex([cfg.memoryDir])
    const all = searchMemory(index, '项目代号蓝鲸', 5)
    assert.equal(all.length, 2, '不过滤时两块都该在')
    const filtered = searchMemory(index, '项目代号蓝鲸', 5, { beforeDate: '2026-11-01' })
    assert.equal(filtered.length, 1, '过掉 11-01 之后的块')
    assert.ok(String(filtered[0].date) <= '2026-11-01')
  } finally { clean(cfg) }
})

test('eligibleChunks：时间窗口的唯一实现（两路共用）', () => {
  const chunks = [
    { text: '十月的事', date: '2026-10-01' },
    { text: '十二月的事', date: '2026-12-01' },
    { text: '没写日期的事' },
  ]
  assert.equal(eligibleChunks(chunks, null).length, 3, '不传 beforeDate = 不过滤')
  const f = eligibleChunks(chunks, '2026-11-01')
  assert.equal(f.length, 2, '未来块被排除、没日期的块保留')
  assert.ok(!f.some((x) => x.date === '2026-12-01'), '12-01 不该在候选里')
})

test('eligibleChunks：afterDate 只过滤日记块，记忆文件不受影响', () => {
  const chunks = [
    { file: 'C:/m/日记/2026-05/2026-05-01.md', text: '五月旧日记', date: '2026-05-01' },
    { file: 'C:/m/日记/2026-11/2026-11-01.md', text: '十一月新日记', date: '2026-11-01' },
    { file: 'C:/m/05-自我.md', text: '关系片段', date: '2026-05-01' },
    { file: 'C:/m/日记/2026-04/2026-04-01.md', text: '没日期' },
  ]
  const f = eligibleChunks(chunks, null, '2026-10-01')
  assert.equal(f.length, 3, '老日记被排除；新日记、记忆文件、没日期的都留')
  assert.ok(!f.some((x) => x.text === '五月旧日记'), '5 月旧日记该被遗忘线挡掉')
  assert.ok(f.some((x) => x.text === '关系片段'), '记忆文件（05）不能被遗忘线带走')
})

// ── 返回层补全（A/B/C）：只改「找到之后给多少」，不碰检索 ──────────
// 这几条保护的是「索引/排序不变、返回变全」。索引链路上任何一样被动到，
// chunkKey（md5(text)）就会失效、向量全废，所以 text 必须原样。

test('lineDate / lineAllowed：没日期的行保留，晚于 beforeDate 的过滤', () => {
  assert.equal(lineDate('- **2026-11-05** · 正文'), '2026-11-05')
  assert.equal(lineDate('- 2026-10-30 · 正文'), '2026-10-30')
  assert.equal(lineDate('- **2026-10-29 08:40** · 正文'), '2026-10-29')
  assert.equal(lineDate('| 2026-11-02 周一 | 表格行 |'), '2026-11-02')
  assert.equal(lineDate('没有日期的普通行'), null)
  assert.equal(lineAllowed('没有日期的普通行', '2026-05-10'), true, '没日期不冤枉')
  assert.equal(lineAllowed('- **2026-01-01** · 过去', '2026-05-10'), true)
  assert.equal(lineAllowed('- **2026-12-31** · 未来', '2026-05-10'), false, '未来行必须挡住')
  assert.equal(lineAllowed('- **2026-12-31** · 未来', null), true, '不传 beforeDate = 不过滤')
})

test('enrichResults：长行补成整行，不比 text 长的就不加 full', () => {
  const cfg = makeCfg()
  try {
    const long = `- **2026-11-05** · ${'很长的正文'.repeat(80)}`
    const short = '- **2026-11-05** · 短的一行'
    const file = join(cfg.memoryDir, 'x.md')
    writeFileSync(file, [short, long].join('\n'), 'utf8')
    // 模拟索引里的块：text 是入库时截到 300 的
    const results = [
      { file, line: 2, text: long.trim().slice(0, 300), score: 1 },
      { file, line: 1, text: short.trim(), score: 0.5 },
    ]
    enrichResults(results, null)
    assert.equal(results[0].full, long.trim(), '命中行超过 300 时返回完整原文')
    assert.ok(results[0].full.length > 300)
    assert.equal(results[1].full, undefined, '本来就短，不需要补')
    assert.equal(results[1].text, short.trim(), 'text 保持原样')
  } finally { clean(cfg) }
})

test('enrichResults：原文件缺失 / 行号越界时静默回退', () => {
  const gone = [{ file: 'C:/nonexistent/never/x.md', line: 3, text: 'abcabc', score: 1 }]
  assert.doesNotThrow(() => enrichResults(gone, null))
  assert.equal(gone[0].full, undefined)
  assert.equal(gone[0].text, 'abcabc')

  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, 'y.md')
    writeFileSync(file, '- **2026-11-05** · 只有一行', 'utf8')
    const out = [{ file, line: 99, text: 'abcabc', score: 1 }]
    assert.doesNotThrow(() => enrichResults(out, null))
    assert.equal(out[0].full, undefined, '行号越界不抛错')
  } finally { clean(cfg) }
})

test('enrichResults：邻居行也走时间窗口，未来行不出现', () => {
  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, 'z.md')
    writeFileSync(file, [
      '- **2026-01-01** · 过去的邻居',
      '- **2026-05-10** · 命中的这一行正文',
      '- **2026-12-31** · 未来的邻居不许出现',
    ].join('\n'), 'utf8')
    const results = [{ file, line: 2, text: '命中的这一行正文', score: 1 }]
    enrichResults(results, '2026-05-10')
    assert.deepEqual(results[0].context, ['- **2026-01-01** · 过去的邻居'])
    assert.ok(!JSON.stringify(results[0]).includes('未来的邻居'), '未来行不能从旁路漏回来')
  } finally { clean(cfg) }
})

test('enrichResults 不改 text：mentionKey 稳定，提及计数不会错位', () => {
  const cfg = makeCfg()
  try {
    const full = `- **2026-11-05** · ${'内容'.repeat(200)}`
    const file = join(cfg.memoryDir, 'k.md')
    writeFileSync(file, full, 'utf8')
    const results = [{ file, line: 1, text: full.slice(0, 300), score: 1 }]
    const before = mentionKey(results[0].file, results[0].text)
    enrichResults(results, null)
    assert.equal(results[0].text.length, 300, 'text 必须仍是入库时的截断版')
    assert.equal(mentionKey(results[0].file, results[0].text), before)
  } finally { clean(cfg) }
})

test('formatResultLines：模型看到的是 full，不是被截到 80 的 text', () => {
  const results = [
    { file: 'C:/m/a.md', line: 7, text: '短文本', full: `完整的一行${'尾巴'.repeat(300)}`, score: 1.2, context: ['上一行的内容'] },
  ]
  const lines = formatResultLines(results, () => 3)
  assert.ok(lines[0].includes('完整的一行'), '应该用 full')
  assert.ok(!lines[0].includes('短文本'), '不该退回到截断的 text')
  assert.ok(lines[0].includes('上下文：'), '上下文要出现在给模型的文本里')
  assert.ok(lines[0].includes('被用上 3 次'))
  assert.ok(lines[0].includes('[a.md:7]'))
})

test('readChatChunks 不再把长消息截到 300（只影响 chat_search）', () => {
  const cfg = makeCfg()
  try {
    const d = new Date(Date.now() - 2 * 86400000)
    const recent = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const dir = join(cfg.workspace, '对话记录', recent.slice(0, 7))
    mkdirSync(dir, { recursive: true })
    const longMsg = '这是一段很长的原话'.repeat(60)
    writeFileSync(join(dir, `${recent}.md`), `**10:00 [用户]**\n${longMsg}`)
    const chunks = readChatChunks(cfg.workspace, 7)
    assert.equal(chunks.length, 1)
    assert.ok(chunks[0].text.includes(longMsg), '长消息应完整保留，不能再被 300 拦腰砍断')
  } finally { clean(cfg) }
})

test('contextLines=0 不附上下文（省 token 时用）', () => {
  const cfg = makeCfg()
  try {
    const file = join(cfg.memoryDir, 'c0.md')
    writeFileSync(file, [
      '- **2026-01-01** · 前一行',
      '- **2026-05-10** · 命中的这一行',
      '- **2026-03-01** · 后一行',
    ].join('\n'), 'utf8')
    const results = [{ file, line: 2, text: '命中的这一行', score: 1 }]
    enrichResults(results, null, { contextLines: 0 })
    assert.equal(results[0].context, undefined, '关掉就不该带上下文')
    assert.equal(results[0].full, '- **2026-05-10** · 命中的这一行', '正文补全照旧（它不随 contextLines 关）')
  } finally { clean(cfg) }
})

test('clampTunables：面板值越界夹回，坏值回落默认', () => {
  const d = { contextLines: 1, resultChars: 400 }
  assert.deepEqual(clampTunables({}, d), { contextLines: 1, resultChars: 400 }, '没存过 = 用配置默认')
  assert.deepEqual(clampTunables({ contextLines: 9, resultChars: 99999 }, d), { contextLines: 5, resultChars: 2000 }, '上限夹住')
  assert.deepEqual(clampTunables({ contextLines: -3, resultChars: 1 }, d), { contextLines: 0, resultChars: 80 }, '下限夹住')
  assert.deepEqual(clampTunables({ contextLines: 'abc', resultChars: null }, d), { contextLines: 1, resultChars: 400 }, '坏值回落')
  assert.deepEqual(clampTunables({ contextLines: 0 }, d), { contextLines: 0, resultChars: 400 }, '0 是有效值，不能被当成空')
})

// 纯函数测试管不到工具 execute 层——这里补一条静态顺序检查。
// 起因：memory_search 里 `tun` 曾被声明在 lines 之后，一调用就 TDZ 崩，
// 而当时 56 个纯函数测试全绿，什么都没抓到。
test('memory_search 的补全顺序：tun 与 enrichResults 都在 lines 之前', () => {
  const src = readFileSync(new URL('./lib/index.js', import.meta.url), 'utf8')
  const decl = src.indexOf('const tun = effectiveTun()')
  const useChars = src.indexOf('maxChars: tun.resultChars')
  const useCtx = src.indexOf('contextLines: tun.contextLines')
  const enrich = src.indexOf('enrichResults(results, beforeDate')
  const lines = src.indexOf('const lines = fallback')
  assert.ok(decl > 0, '找不到 tun 的声明，检查是不是改名了')
  assert.ok(useChars > decl && useCtx > decl, 'tun 必须先声明再使用，否则 TDZ')
  assert.ok(enrich > 0 && lines > enrich, 'enrichResults 必须在拼 lines 之前，否则渲染的是旧内容')
  assert.ok(decl < lines, 'tun 在 lines 之前声明')
})

test('isCasualQuery：情绪闲聊不翻旧账，问句/记忆触发词不拦', async () => {
  const { isCasualQuery } = await import('./lib/index.js')
  assert.ok(isCasualQuery('今天好累啊'), '情绪陈述该拦')
  assert.ok(isCasualQuery('累死了'))
  assert.ok(isCasualQuery('好烦'))
  assert.equal(isCasualQuery('上次说的那个餐厅'), false, '记忆触发词不该拦')
  assert.equal(isCasualQuery('你记得我生日吗'), false)
  assert.equal(isCasualQuery('我喜欢吃什么'), false)
  assert.equal(isCasualQuery('今天吃了什么'), false)
})

test('package.json：无 BOM 且是合法 JSON（DSH 会直接解析它，坏一个字节插件就静默不加载）', () => {
  const raw = readFileSync(new URL('./package.json', import.meta.url), 'utf8')
  assert.notEqual(raw.charCodeAt(0), 0xfeff, 'package.json 有 BOM——DSH 会报 "not valid JSON" 并静默跳过插件')
  const p = JSON.parse(raw)
  assert.ok(p.name && p.version && p.main, 'name/version/main 必须存在')
  assert.ok(p.exports && p.exports['.'], 'exports["."] 必须指向入口')
})

test('parseFacts 解析〔说话:〕来源分级（2026-12-01 加）', () => {
  const cfg = makeCfg()
  try {
    writeFileSync(join(cfg.memoryDir, '14-事实行.md'), [
      '- **2026-12-01** · 〔事实:F101〕〔记录:2026-12-01〕〔生效:2026-12-01〕〔状态:现行〕〔说话:用户〕用户说他喜欢茉莉花茶 〔来源:12-进行中.md:1〕',
      '- **2026-12-01** · 〔事实:F102〕〔记录:2026-12-01〕〔生效:2026-12-01〕〔状态:现行〕〔说话:AI〕助手推断用户最近压力大 〔来源:12-进行中.md:2〕',
      '- **2026-12-01** · 〔事实:F103〕〔记录:2026-12-01〕〔状态:现行〕没有说话字段的老格式 〔来源:13-重要记忆.md:3〕',
    ].join('\n'))
    const facts = parseFacts(cfg.memoryDir, '2026-12-01')
    const byId = Object.fromEntries(facts.map((f) => [f.id, f]))
    assert.equal(byId.F101.speaker, '用户')
    assert.equal(byId.F102.speaker, 'AI')
    assert.equal(byId.F103.speaker, '') // 缺字段 = 空（兼容旧格式）
  } finally {
    clean(cfg)
  }
})

test('rrfMerge 时间衰减（recencyHalfLife）', () => {
  const word = [
    { file: 'a.md', line: 1, text: '旧事', date: '2026-01-01' },
    { file: 'b.md', line: 2, text: '新事', date: '2026-12-01' },
  ]
  // 关闭（默认）：保持词面顺序
  const off = rrfMerge(word, [], 10)
  assert.equal(off[0].line, 1)
  // 开 30 天半衰：新事（1 天）应该排到旧事（335 天）前面
  const on = rrfMerge(word, [], 10, 60, { halfLifeDays: 30, today: '2026-12-02' })
  assert.equal(on[0].line, 2)
  // 没日期的块不惩罚（两轮都应保留）
  const noDate = [
    { file: 'c.md', line: 3, text: '无日期', },
    { file: 'd.md', line: 4, text: '无日期2', },
  ]
  const r = rrfMerge(noDate, [], 10, 60, { halfLifeDays: 30, today: '2026-12-02' })
  assert.equal(r.length, 2)
})

test('entityOfChunk 只收高辨识度实体', () => {
  const t1 = entityOfChunk('主人指定自称"人家" 〔钩子：搬家、人民路、汤团〕')
  assert.ok(t1.includes('搬家') && t1.includes('人民路') && t1.includes('汤团'))
  assert.ok(!t1.includes('今天'))
  const t2 = entityOfChunk('他喜欢《JOJO》和「浆水菜」，今天又吃了')
  assert.ok(t2.includes('JOJO') && t2.includes('浆水菜'))
  assert.ok(!t2.includes('今天'))
})

test('dateFetch 按日期直达，记忆优先于日记', () => {
  const chunks = [
    { file: '日记.md', line: 1, text: '今天天气不错', date: '2026-11-08', source: 'diary' },
    { file: '重要记忆.md', line: 2, text: '把魔鱼爽做成零食', date: '2026-11-08', source: 'memory' },
    { file: '其他.md', line: 3, text: '别的日子', date: '2026-11-09', source: 'memory' },
  ]
  const index = { chunks, byDate: { '2026-11-08': [0, 1], '2026-11-09': [2] } }
  const got = dateFetch(index, '2026-11-08', '魔鱼爽', { max: 2 })
  assert.equal(got.length, 2)
  assert.equal(got[0].file, '重要记忆.md', '同一天记忆条目优先于日记')
  assert.equal(dateFetch(index, '2026-12-01', '', { max: 2 }).length, 0, '那天没块就返回空')
})

test('markTopicFreshness 同主题旧条目标历史', () => {
  const rs = [
    { file: 'a.md', line: 1, text: '咖啡店改成了人民路分店', date: '2026-11-01' },
    { file: 'a.md', line: 2, text: '咖啡店现在改到新街口', date: '2026-12-01' },
    { file: 'b.md', line: 3, text: '完全无关的天气记录', date: '2026-12-02' },
  ]
  markTopicFreshness(rs)
  assert.ok(rs[0]._superseded, '旧的同主题条目标「旧记录」')
  assert.ok(rs[1]._latest, '最新那条标「最新状态」')
  assert.ok(!rs[2]._superseded && !rs[2]._latest, '无关的不标')
})

test('searchMemory 数字词共现门控', () => {
  const chunks = [
    { file: 'a.md', line: 1, text: '他说 88 号是旧地址', date: '2026-10-01' },
    { file: 'b.md', line: 2, text: '旧地址是人民路 88 号', date: '2026-10-02' },
    { file: 'c.md', line: 3, text: '今天天气不错', date: '2026-10-03' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const index = { chunks, df }
  // 只问数字：不应单独命中（88 不是长数字）
  const onlyNum = searchMemory(index, '88', 10, {})
  assert.equal(onlyNum.length, 0, '数字单独出现不命中')
  // 语义词 + 数字：应命中
  const mixed = searchMemory(index, '地址 88', 10, {})
  assert.ok(mixed.length >= 1, '语义词+数字应命中')
})

test('rrfMerge IDF 覆盖加权（乘性，不吞 RRF）', () => {
  const word = [
    { file: 'b.md', line: 2, text: '今天天气不错', date: '2026-10-02' },
    { file: 'a.md', line: 1, text: '旧地址是人民路 88 号', date: '2026-10-01' },
  ]
  const df = { '人民': 1, '民路': 1, '旧地': 1, '地址': 2 }
  const off = rrfMerge(word, [], 10, 60, { alpha: 0 })
  assert.equal(off[0].line, 2, '不加权时 rank0 第一')
  const on = rrfMerge(word, [], 10, 60, { alpha: 0.3, query: '人民路 地址', df, N: 10 })
  assert.equal(on[0].line, 1, '覆盖率高的一条被乘性加权顶上来')
})

test('annotateRelativeDates 相对日期旁注（带护栏）', () => {
  // 基本 + 跨年
  assert.equal(annotateRelativeDates('昨天刚修完', '2026-12-04'), '昨天[2026-12-03 周四]刚修完')
  assert.equal(annotateRelativeDates('明天交', '2026-12-31'), '明天[2027-01-01 周五]交')
  // 周词：2026-12-04 是周五
  assert.equal(annotateRelativeDates('下周二复查', '2026-12-04'), '下周二[2026-12-08 周二]复查')
  // weekdayOf（UTC，纯日期）
  assert.equal(weekdayOf('2026-12-05'), '周六')
  assert.equal(weekdayOf('2026-12-08'), '周二')
  assert.equal(weekdayOf('乱写'), '')
  // 裸周X 不碰
  assert.equal(annotateRelativeDates('周三开会', '2026-12-04'), '周三开会')
  // 防套娃
  assert.equal(annotateRelativeDates('下周二[2026-12-08]复查', '2026-12-04'), '下周二[2026-12-08]复查')
  // 无锚点不换
  assert.equal(annotateRelativeDates('昨天刚修完', ''), '昨天刚修完')
})

test('scanDueToday 只收今天的到期（两种标签都认）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'due-'))
  writeFileSync(join(dir, '用户画像.md'), '- **2026-12-04** · 比赛结果公布 〔槽:到期:2026-12-04〕\n- 旧事 〔到期:2026-11-01〕\n', 'utf8')
  const out = scanDueToday(dir, '2026-12-04')
  assert.equal(out.length, 1)
  assert.ok(out[0].text.includes('比赛结果公布'))
  const none = scanDueToday(dir, '2026-12-05')
  assert.equal(none.length, 0)
})

test('clipAroundHit 命中词居中截窗（长文本不砍掉答案）', () => {
  const text = '开头'.repeat(100) + '搬家那天拆了 XRH66' + '尾巴'.repeat(100)
  const out = clipAroundHit(text, ['搬家'], 60)
  assert.ok(out.includes('搬家'), '命中词保留在窗内')
  assert.ok(out.length <= 62, '不超预算（含省略号）')
  assert.ok(out.startsWith('…'), '前面有截断标记')
  const short = clipAroundHit('短文本', ['搬家'], 60)
  assert.equal(short, '短文本', '短文本原样返回')
})

test('carry 标题继承：标题下的无主语行能被标题词搜到', () => {
  const dir = mkdtempSync(join(tmpdir(), 'carry-'))
  writeFileSync(join(dir, '日记.md'), '# 日记\n\n## 换显卡\n\n折腾了一晚上终于点亮了，风扇还嗡嗡响\n\n今天天气不错出去走走\n', 'utf8')
  const index = buildIndex([dir])
  const hits = searchMemory(index, '显卡', 10, {})
  assert.ok(hits.length >= 1, '搜得到标题下的孤行')
  assert.ok(hits[0].text.includes('点亮'), '命中的是孤行正文')
  assert.ok(!hits[0].text.includes('换显卡'), '展示原文不含 carry')
})

test('copyDirTree 把对话记录整个搬到新位置（移动语义：源清空、同名保留新版本）', () => {
  const src = mkdtempSync(join(tmpdir(), 'cdt-src-'))
  const dst = mkdtempSync(join(tmpdir(), 'cdt-dst-'))
  mkdirSync(join(src, '2026-12'), { recursive: true })
  writeFileSync(join(src, '2026-12', '2026-12-01.md'), 'old-a', 'utf8')
  writeFileSync(join(src, '2026-12', '2026-12-02.md'), 'old-b', 'utf8')
  mkdirSync(join(dst, '2026-12'), { recursive: true })
  writeFileSync(join(dst, '2026-12', '2026-12-02.md'), 'new-b', 'utf8')
  const r = copyDirTree(src, dst)
  assert.equal(r.copied, 1, '只复制新位置没有的文件')
  assert.equal(r.removed, 2, '源文件都清掉（含同名旧副本）')
  assert.equal(readFileSync(join(dst, '2026-12', '2026-12-01.md'), 'utf8'), 'old-a')
  assert.equal(readFileSync(join(dst, '2026-12', '2026-12-02.md'), 'utf8'), 'new-b', '同名保留新版本')
  assert.ok(!existsSync(join(src, '2026-12')), '源目录已清空/删除（不留副本）')
})

test('copyDirTree 安全护栏：同目录不删、父子拒绝套娃、同名按 mtime 留新', () => {
  const a = mkdtempSync(join(tmpdir(), 'cdt-a-'))
  mkdirSync(join(a, '2026-12'), { recursive: true })
  writeFileSync(join(a, '2026-12', '2026-12-01.md'), 'x', 'utf8')
  // 同目录（含大小写/斜杠差异）：什么都不做，不删
  const r1 = copyDirTree(a, a.toUpperCase())
  assert.equal(r1.skipped, 'same', '同目录跳过')
  assert.ok(existsSync(join(a, '2026-12', '2026-12-01.md')), '同目录文件没被删')
  // 父子互含：拒绝
  const r2 = copyDirTree(a, join(a, '对话记录'))
  assert.equal(r2.skipped, 'nested', '父子互含跳过')
  // 同名按 mtime：目标更新 → 删旧副本；源更新 → 覆盖
  const b = mkdtempSync(join(tmpdir(), 'cdt-b-'))
  mkdirSync(join(b, '2026-12'), { recursive: true })
  writeFileSync(join(b, '2026-12', '2026-12-01.md'), 'new', 'utf8')
  const now = Date.now()
  utimesSync(join(b, '2026-12', '2026-12-01.md'), new Date(now), new Date(now))
  utimesSync(join(a, '2026-12', '2026-12-01.md'), new Date(now - 60000), new Date(now - 60000))
  const r3 = copyDirTree(a, b)
  assert.equal(r3.copied, 0)
  assert.equal(r3.removed, 1, '目标更新 → 删旧副本')
  assert.equal(readFileSync(join(b, '2026-12', '2026-12-01.md'), 'utf8'), 'new', '目标版本保留')
})

test('readChatDay 支持显式对话记录根目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'cd-root-'))
  const ws = mkdtempSync(join(tmpdir(), 'cd-ws-'))
  mkdirSync(join(root, '2026-12'), { recursive: true })
  writeFileSync(join(root, '2026-12', '2026-12-04.md'), '**10:00 [用户]**\n\n你好啊\n', 'utf8')
  const hit = readChatDay(ws, '2026-12-04', root)
  assert.ok(hit.length >= 1, '按显式根目录读到')
  const miss = readChatDay(ws, '2026-12-04')
  assert.equal(miss.length, 0, '默认根目录（workspace/对话记录）没有')
})

test('exportChatDay 导出指定日对话（幂等）', () => {
  const root = mkdtempSync(join(tmpdir(), 'sess-'))
  const ws = mkdtempSync(join(tmpdir(), 'ws-'))
  const sdir = join(root, 'p1', 'session-abc')
  mkdirSync(sdir, { recursive: true })
  const t0 = new Date('2026-12-04T10:00:00+08:00').getTime()
  const lines = [
    { type: 'session', cwd: ws, time: t0 },
    { type: 'user/message', time: t0, data: { content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } } },
    { type: 'assistant/message', time: t0 + 5000, data: { content: [{ type: 'text', text: '在呢' }] } },
  ]
  writeFileSync(join(sdir, 'session.v4.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8')
  const r = exportChatDay({ ws, day: '2026-12-04', sessionsRoot: root })
  assert.ok(r.ok && r.path, '导出成功')
  const txt = readFileSync(r.path, 'utf8')
  assert.ok(txt.includes('你好') && txt.includes('在呢'), '包含双方消息')
  const again = exportChatDay({ ws, day: '2026-12-04', sessionsRoot: root })
  assert.equal(again.skipped, true, '幂等：已存在跳过')
})

test('markTopicFreshness 3.1：无变更词不误标，有变更词成对标示', () => {
  const noChange = [
    { text: '咖啡店在人民路', date: '2026-12-01', score: 1 },
    { text: '咖啡店在新街口', date: '2026-12-03', score: 1 },
  ]
  const out1 = markTopicFreshness(noChange)
  assert.ok(!out1.some((r) => r._superseded || r._latest), '无变更词不标')
  // 同主题、较新块含变更词：旧记录·后续有更新 / 最新状态
  const changed = [
    { text: '搬家公司约了周六，周六上午搬家', date: '2026-12-01', score: 1 },
    { text: '搬家公司说推迟到下周日，改期了', date: '2026-12-03', score: 1 },
  ]
  const out2 = markTopicFreshness(changed)
  const old = out2.find((r) => r.date === '2026-12-01')
  const nw = out2.find((r) => r.date === '2026-12-03')
  assert.ok(old._superseded, '旧条目标旧记录')
  assert.ok(nw._latest, '最新条目标最新状态')
})

test('demoteSuperseded 非历史查询后移、历史查询保持原序', () => {
  const mk = () => [
    { id: 1, _superseded: true },
    { id: 2 },
    { id: 3, _latest: true },
  ]
  const out = demoteSuperseded(mk(), '最近怎么样')
  assert.equal(out[0].id, 3, '最新在前')
  assert.equal(out[2].id, 1, '旧记录在后')
  const hist = demoteSuperseded(mk(), '以前说过什么')
  assert.equal(hist[0].id, 1, '历史查询保持原序')
})

test('SQLite 缓存一致性：carry 进 df、perFile 重建', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-'))
  mkdirSync(join(dir, '日记'), { recursive: true })
  writeFileSync(join(dir, '日记', '2026-12-01.md'), '## 换显卡\n\n折腾了一晚上终于点亮了，风扇还嗡嗡响\n', 'utf8')
  const db = join(dir, 'index.db')
  loadOrBuildSqlite([dir, join(dir, '日记')], db, 2)
  const i2 = loadOrBuildSqlite([dir, join(dir, '日记')], db, 2)
  const idx = i2.index || i2
  assert.ok(Object.keys(idx.df || {}).some((k) => k.includes('显卡')), '缓存命中后 carry 词在 df 里')
  assert.ok(idx.perFile && Object.keys(idx.perFile).length >= 1, 'perFile 重建')
})

test('copyDirTree 尾斜杠自保护（同目录 skipped:same 不删文件）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cdt-slash-'))
  writeFileSync(join(dir, 'a.md'), 'x', 'utf8')
  const r = copyDirTree(dir + '\\', dir)
  assert.equal(r.skipped, 'same', '尾斜杠差异仍判同一目录')
  assert.ok(existsSync(join(dir, 'a.md')), '文件没被删')
})

test('exportChatDay 分工作区导出 + readChatDay 合并读', () => {
  const root = mkdtempSync(join(tmpdir(), 'sess2-'))
  const wsA = mkdtempSync(join(tmpdir(), 'wsA-'))
  const wsB = mkdtempSync(join(tmpdir(), 'wsB-'))
  const t0 = new Date('2026-12-04T10:00:00+08:00').getTime()
  const mkS = (dir, cwd, text) => {
    mkdirSync(join(root, dir, 'session-x'), { recursive: true })
    const lines = [
      { type: 'session', cwd, time: t0 },
      { type: 'user/message', time: t0, data: { content: [{ type: 'text', text }], source: { kind: 'user' } } },
      { type: 'assistant/message', time: t0 + 1000, data: { content: [{ type: 'text', text: '收到' }] } },
    ]
    writeFileSync(join(root, dir, 'session-x', 'session.v4.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8')
  }
  mkS('a', wsA, 'A区的消息')
  mkS('b', wsB, 'B区的消息')
  const r = exportChatDay({ ws: wsA, day: '2026-12-04', sessionsRoot: root })
  assert.ok(r.ok && r.paths && r.paths.length === 2, '两个工作区各一个文件')
  const nameA = wsA.replace(/\\/g, '/').split('/').pop()
  assert.ok(r.paths.some((p) => p.includes(nameA)), 'A 区子目录存在')
  const day = readChatDay(wsA, '2026-12-04', join(wsA, '对话记录'))
  assert.ok(day.some((c) => c.text.includes('A区的消息')) && day.some((c) => c.text.includes('B区的消息')), 'readChatDay 合并两区')
})

test('apply 冒烟：statusText 与 memory_search.execute 不崩（防 ReferenceError）', async () => {
  const home = join(homedir(), '.dsh')
  const flowFile = join(home, 'memory-keeper-flow.json')
  let flowBackup = null
  try { flowBackup = readFileSync(flowFile, 'utf8') } catch { flowBackup = null }
  try {
    const memoryDir = mkdtempSync(join(tmpdir(), 'mem-smoke-'))
    const workspace = mkdtempSync(join(tmpdir(), 'ws-smoke-'))
    const sections = []
    const tools = []
    const sctx = {
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      systemPrompt: {
        section: (def) => { sections.push(def); return () => {} },
        context: () => () => {},
        getContextOrder: () => 100,
      },
    }
    const wctx = { effect: () => () => {}, webServer: { register: () => () => {} } }
    const ctx = {
      on: () => () => {},
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      inject: (deps, cb) => {
        if (deps.includes('systemPrompt')) cb(sctx)
        else if (deps.includes('webServer')) cb(wctx)
      },
      tools: { register: (t) => { tools.push(t) } },
      workingDirectory: { get: () => '' },
      logger: { info: () => {}, warn: () => {} },
    }
    await apply(ctx, { workspace, memoryDir, autoExportChat: false, chatExportDir: join(memoryDir, '对话记录') })
    const status = sections.find((s) => s.name === 'memory-keeper:status')
    assert.ok(status, '状态卡 section 已注册')
    const txt = await status.text({ agent: undefined })
    assert.ok(typeof txt === 'string', 'statusText 正常返回')
    const ms = tools.find((t) => t.name === 'memory_search')
    assert.ok(ms, 'memory_search 已注册')
    const out = await ms.execute({ query: '冒烟测试' })
    assert.ok(out && typeof out.text === 'string', 'memory_search.execute 不崩')
    if (Array.isArray(out.results)) {
      for (const r of out.results) assert.ok(!Object.keys(r).some((k) => k.startsWith('_')), 'results 无 _ 前缀内部键')
    }
    const msave = tools.find((t) => t.name === 'memory_save')
    assert.ok(msave, 'memory_save 已注册')
    const s1 = await msave.execute({ kind: 'slot', key: '测试键', text: '第一版' })
    assert.ok(s1 && s1.replaced === 0, 'slot 新增 replaced=0')
    const s2 = await msave.execute({ kind: 'slot', key: '测试键', text: '第二版' })
    assert.ok(s2 && s2.replaced === 1 && typeof s2.replaced === 'number', 'slot 覆写 replaced=1（number，不撞 schema）')
  } finally {
    try { if (flowBackup != null) writeFileSync(flowFile, flowBackup, 'utf8') } catch { /* ignore */ }
  }
})
test('scanWorkspaces 三层会话结构 + norm 去重', () => {
  const root = mkdtempSync(join(tmpdir(), 'sess-scan-'))
  const mk = (enc, name, cwd) => {
    mkdirSync(join(root, enc, name), { recursive: true })
    const lines = [{ type: 'session', cwd, time: 1 }]
    writeFileSync(join(root, enc, name, 'session.v4.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'), 'utf8')
  }
  mk('encA', 'session-1', 'D:\\wsA')
  mk('encA', 'session-2', 'D:\\wsA')
  mk('encB', 'session-1', 'D:\\wsA') // 同 cwd 不同编码目录 → 合并
  mk('encC', 'session-1', 'D:\\wsB')
  const out = scanWorkspaces(root)
  assert.equal(out.length, 2, '两个工作区')
  const a = out.find((w) => w.cwd === 'D:\\wsA')
  assert.equal(a.sessions, 3, '同工作区会话数合并')
  const b = out.find((w) => w.cwd === 'D:\\wsB')
  assert.ok(b && b.slug === 'wsb', 'slug 小写 basename')
})
test('memory_save slot：新增/原地覆写/删除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-slot-'))
  const file = join(dir, '槽位.md')
  const a = writeSlot(file, { key: '忌口', text: '不吃香菜', subkind: '偏好' })
  assert.ok(a.ok && !a.replaced)
  assert.ok(readFileSync(file, 'utf8').includes('- 〔槽:偏好:忌口〕不吃香菜'))
  const b = writeSlot(file, { key: '忌口', text: '不吃香菜和葱', subkind: '偏好' })
  assert.ok(b.ok && b.replaced, '同 key 原地覆写')
  const txt = readFileSync(file, 'utf8')
  assert.ok(txt.includes('不吃香菜和葱') && !txt.includes('不吃香菜\n'), '旧值被替换')
  assert.equal((txt.match(/忌口/g) || []).length, 1, '不重复')
  const c = writeSlot(file, { key: '忌口', action: 'delete' })
  assert.ok(c.ok && c.deleted === 1, 'delete 删掉该行')
  assert.ok(!readFileSync(file, 'utf8').includes('忌口'))
})

test('memory_save slot 到期行能被状态卡扫描识别', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-due-'))
  const file = join(dir, '槽位.md')
  writeSlot(file, { key: '体检', text: '上午空腹', subkind: '到期', due: '2026-12-15' })
  const line = readFileSync(file, 'utf8').split('\n').find((l) => l.includes('〔槽:到期:2026-12-15〕'))
  assert.ok(line && line.startsWith('- 〔槽:'), '槽位行格式与 buildStatus 扫描一致')
})

test('memory_save fact：parseFacts 能解析 speaker/due/precision', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-fact-'))
  const file = join(dir, '事实行.md')
  const r = writeFact(file, { text: '周五聚餐', date: '2026-12-07', speaker: '用户', due: '2026-12-11', precision: '精确' })
  assert.ok(r.ok && /^F\d{6}-01$/.test(r.id), 'ID 形如 F261207-01')
  const facts = parseFacts(dir, '2026-12-07')
  const f = facts.find((x) => x.text.includes('周五聚餐'))
  assert.ok(f && f.speaker === '用户' && f.due === '2026-12-11' && f.precision === '精确' && f.status === '现行')
})

test('memory_save fact replaces 把旧行标已取代且保留原文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-rep-'))
  const file = join(dir, '事实行.md')
  writeFact(file, { text: '周三聚餐', date: '2026-12-07' })
  const b = writeFact(file, { text: '改到周五了', date: '2026-12-07', replaces: '周三聚餐' })
  assert.ok(b.ok && b.replaced === 1, '旧行被标已取代')
  const txt = readFileSync(file, 'utf8')
  assert.ok(txt.includes('周三聚餐') && txt.includes('〔状态:已取代〕'), '旧行保留原文并标已取代')
  const facts = parseFacts(dir, '2026-12-07')
  assert.ok(facts.find((x) => x.text.includes('周三聚餐')).status === '已取代')
  assert.ok(facts.find((x) => x.text.includes('改到周五了')).status === '现行')
})

test('memory_save important：listRelations 解析 + 幂等', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-imp-'))
  const file = join(dir, '重要记忆.md')
  const a = writeImportant(file, { text: '她第一次主动说想人家', date: '2026-12-07', importance: 85 })
  assert.ok(a.ok)
  const rels = listRelations(dir, '2026-12-07')
  const r = rels.find((x) => x.text.includes('她第一次主动'))
  assert.ok(r && r.weight === 85, '重要度被解析')
  const b = writeImportant(file, { text: '她第一次主动说想人家', date: '2026-12-07' })
  assert.ok(b.skipped, '同正文幂等跳过')
})

test('memory_save persona scope：写记忆库/<id>/ 不串根目录', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-plan-'))
  const sub = join(dir, 'dsh')
  const r = writeSlot(join(sub, '槽位.md'), { key: '当前项目', text: '多鱼模式', subkind: '进行中' })
  assert.ok(r.ok)
  assert.ok(existsSync(join(sub, '槽位.md')), '子目录文件已建')
  assert.ok(!existsSync(join(dir, '槽位.md')), '根目录没被写')
})
test('memory_save slot 精确键位：key 不误伤正文含同词的无关槽位', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-key-'))
  const file = join(dir, '槽位.md')
  writeSlot(file, { key: '作息', text: '晚上写插件到1点', subkind: '偏好' })
  const r = writeSlot(file, { key: '插件', text: '在写多鱼模式', subkind: '进行中' })
  assert.ok(r.ok && r.replaced === 0, '不匹配作息行')
  const txt = readFileSync(file, 'utf8')
  assert.ok(txt.includes('〔槽:偏好:作息〕晚上写插件到1点'), '作息行没被覆盖')
  assert.ok(txt.includes('〔槽:进行中:插件〕在写多鱼模式'), '新行已加')
})

test('memory_save fact 非法 due 明确报错 + important 非数字重要度兜底', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-val-'))
  const r = writeFact(join(dir, '事实行.md'), { text: '测试', due: '明天' })
  assert.ok(!r.ok && /due/.test(r.reason), '非法 due 报错')
  const i = writeImportant(join(dir, '重要记忆.md'), { text: '测试重要', importance: 'abc' })
  assert.ok(i.ok && readFileSync(join(dir, '重要记忆.md'), 'utf8').includes('〔重要度 70〕'), '非数字 importance 兜底 70')
})

test('buildStatus 工作区不存在时给醒目提示（2026-12-07 加）', () => {
  const r = buildStatus({ today: '2026-12-07', tomorrow: '2026-12-08', workspace: join(tmpdir(), 'dsh-no-workspace-xyz'), memoryDir: join(tmpdir(), 'dsh-no-mem-xyz'), staleDays: 45, chatDir: '' })
  assert.ok(r.text.includes('工作区不存在'), '状态卡有警告')
  assert.ok(r.raw.workspaceMissing === true, 'raw 透出 workspaceMissing')
})

test('BM25F：槽位键压过长日记正文（Gate 1）', () => {
  const chunks = [
    { file: 'f', line: 0, text: '今天的日记里提到了咖啡、咖啡机、咖啡豆和咖啡店，但都是流水账正文，没有结构化标签 ' + 'x'.repeat(200), date: '2026-12-01' },
    { file: 'f', line: 1, text: '- 〔槽:偏好:咖啡〕只喝美式，不加糖', date: '2026-12-01' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const r = searchMemory({ chunks, df }, '咖啡偏好', 5, {})
  assert.ok(r.length >= 1, '有结果')
  assert.ok(r[0].line === 1, '槽位排在长日记前（head 加权生效）')
})

test('BM25F：大量空 head 无 NaN（非空均值）', () => {
  const chunks = []
  for (let i = 0; i < 100; i++) chunks.push({ file: 'f', line: i, text: '普通日记第' + i + '条，没有结构化标签', date: '2026-12-01' })
  chunks.push({ file: 'f', line: 100, text: '- 〔槽:偏好:测试〕结构化槽位', date: '2026-12-01' })
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const r = searchMemory({ chunks, df }, '测试', 10, {})
  assert.ok(r.length >= 1, '有结果')
  for (const x of r) assert.ok(Number.isFinite(x.score), 'score 有限：' + x.score)
  assert.ok(r[0].line === 100, '槽位命中')
})

test('BM25F：纯正文无标签时稳定出结果', () => {
  const chunks = [
    { file: 'f', line: 0, text: '用户喜欢喝咖啡', date: '2026-12-01' },
    { file: 'f', line: 1, text: '用户喜欢喝茶', date: '2026-12-01' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const r = searchMemory({ chunks, df }, '咖啡', 5, {})
  assert.ok(r.length >= 1 && r[0].line === 0, '正文命中')
  assert.ok(Number.isFinite(r[0].score), 'score 有限')
})

test('BM25F 开关是真开关：bm25f:false 走旧单字段 BM25（2026-12-08 修）', () => {
  const chunks = [
    { file: 'f', line: 0, text: '日记正文里反复提到咖啡机、咖啡豆、咖啡店，流水账 ' + 'x'.repeat(200), date: '2026-12-01' },
    { file: 'f', line: 1, text: '- 〔槽:偏好:咖啡〕只喝美式', date: '2026-12-01' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const index = { chunks, df }
  const on = searchMemory(index, '美式', 5, { bm25f: true })
  const off = searchMemory(index, '美式', 5, { bm25f: false })
  const onB = on.find((x) => x.line === 1)
  const offB = off.find((x) => x.line === 1)
  assert.ok(onB && offB, '两路都命中 B')
  assert.ok(onB.score !== offB.score, '同一块开/关分数不同（真切换）：' + onB.score + ' vs ' + offB.score)
  assert.ok(onB.score > offB.score, 'head 加权让 BM25F 分更高：' + onB.score + ' > ' + offB.score)
})

test('BM25F：titleM 兼容 "- **日期 · 标题**"（relations.md 写法）', () => {
  const chunks = [
    { file: 'f', line: 0, text: '- **2026-12-01 · 咖啡店新开的**：正文内容在这里', date: '2026-12-01' },
    { file: 'f', line: 1, text: '咖啡店新开 普通正文，没有标题 ' + 'x'.repeat(200), date: '2026-12-01' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const r = searchMemory({ chunks, df }, '咖啡店新开', 5, {})
  assert.ok(r.length >= 1 && r[0].line === 0, '标题块排前（head 命中）')
})

test('writeFact replaces：旧行同时含〔状态:已取代〕与〔已改为:...〕（v0.9.3）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ms-rep-'))
  const file = join(dir, '事实行.md')
  writeFact(file, { text: '周三复查', date: '2026-12-01' })
  writeFact(file, { text: '28号复查', date: '2026-12-02', replaces: '周三复查' })
  const txt = readFileSync(file, 'utf8')
  const oldLine = txt.split('\n').find((l) => l.includes('周三复查') && l.includes('已取代'))
  assert.ok(oldLine && oldLine.includes('〔已改为:28号复查〕'), '旧行带已改为摘要')
  const facts = parseFacts(dir, '2026-12-02')
  const old = facts.find((x) => x.text && x.text.includes('周三复查'))
  assert.ok(old && old.status === '已取代', 'parseFacts 仍识别为已取代')
})

test('formatResultLines：未来到期行动态剩余天数（v0.9.3）', () => {
  const fmt = (due, today) => formatResultLines([{ file: 'f', line: 1, text: `- **2026-12-01** · 复查 〔到期:${due}〕`, score: 1, why: ['复查'], date: '2026-12-01' }], () => 0, { today })[0]
  assert.ok(fmt('2026-12-08', '2026-12-08').includes('〔今天到期〕'), '今天')
  assert.ok(fmt('2026-12-09', '2026-12-08').includes('〔明天到期〕'), '明天')
  assert.ok(fmt('2026-12-13', '2026-12-08').includes('〔还有 5 天到期〕'), '5 天后')
  assert.ok(!/〔(?:今天|明天|还有 \d+ 天)到期〕/.test(fmt('2026-12-01', '2026-12-08')), '过去不加标签')
  assert.ok(!fmt('2026-12-09', '2026-12-08').includes('}，'), '渲染结果不含多余右花括号')
})

test('mentionKey/clipAroundHit 代理对安全截断（v0.9.3）', () => {
  const key = mentionKey('f.md', '🎉'.repeat(20))
  assert.ok(key.isWellFormed(), 'mentionKey 不产生孤立代理对')
  const txt = '关键词🎉🎉🎉🌊🌊🌊' + 'x'.repeat(50)
  const out = clipAroundHit(txt, ['关键词'], 10)
  assert.ok(out.isWellFormed(), 'clipAroundHit 不产生孤立代理对')
})


// ── v0.9.4 审计修复回归 ───────────────────────────────────────────────
test('scanFactConflicts 跳过〔状态:已取代〕且 extractWho 忽略〔已改为:〕（v0.9.4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'conflict-'))
  try {
    writeFileSync(join(dir, '事实行.md'), [
      '- **2026-12-01** · 称呼改成了「老板」 〔状态:已取代〕〔已改为:叫主人〕',
      '- **2026-12-02** · 称呼叫「主人」 〔状态:现行〕〔说话:用户〕',
    ].join('\n') + '\n', 'utf8')
    const c = scanFactConflicts(dir)
    assert.equal(c.find((x) => x.topic === '称呼'), undefined, '已取代行不参与冲突计数')
    assert.equal(extractWho('〔重要度 80〕〔状态:现行〕〔已改为:新称呼〕'), null, '已改为不是署名')
    assert.equal(extractWho('〔重要度 80〕〔时间精度:精确〕〔验证:已核〕'), null, '时间精度/验证不是署名')
    assert.equal(extractWho('〔重要度 80〕〔已改为:新称呼〕〔大肥鱼〕'), '大肥鱼', '真正的署名照常识别')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('loadRelationsAll 支持 personaIds：扫子目录重要记忆（v0.9.4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rels-'))
  try {
    mkdirSync(join(dir, 'fishA'), { recursive: true })
    writeFileSync(join(dir, '重要记忆.md'), '- **2026-12-01** · 根目录片段 〔重要度 80〕\n', 'utf8')
    writeFileSync(join(dir, 'fishA', '重要记忆.md'), '- **2026-12-02** · 子目录片段 〔重要度 70〕〔fishA〕\n', 'utf8')
    const rels = loadRelationsAll(dir, ['fishA'])
    assert.ok(rels.some((r) => /根目录片段/.test(r.raw)), '根目录照常收')
    assert.ok(rels.some((r) => /子目录片段/.test(r.raw) && r.file.includes('fishA')), '子目录也收')
    const onlyRoot = loadRelationsAll(dir)
    assert.ok(!onlyRoot.some((r) => /子目录片段/.test(r.raw)), '不传 personaIds 不扫子目录（老行为不变）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('buildStatus convoExported 兼容分工作区导出目录（v0.9.4）', () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    const yest = dayShift(today, -1)
    const ym = yest.slice(0, 7)
    mkdirSync(join(cfg.memoryDir, '对话记录', 'wsA', ym), { recursive: true })
    writeFileSync(join(cfg.memoryDir, '对话记录', 'wsA', ym, `${yest}.md`), '# 对话\n', 'utf8')
    const st = buildStatus({
      today, tomorrow: dayShift(today, 1), workspace: cfg.workspace, memoryDir: cfg.memoryDir,
      staleDays: 90, chatDir: join(cfg.memoryDir, '对话记录'),
    })
    assert.equal(st.raw.convoExported, true, '分工作区子目录命中')
  } finally { clean(cfg) }
})


// ── v1.0.0 Commit 2A：整句截窗 + 分级装包 ─────────────────────────────
test('clipSentenceSafe：句界收口、开头无孤立标点、emoji 代理对安全（v1.0.0）', () => {
  const long = '第一句话。'.repeat(30) + '核心命中词' + '。最后一句话。'.repeat(30)
  const out = clipSentenceSafe(long, ['核心命中词'], 120)
  assert.ok(out.includes('核心命中词'), '命中词保留')
  assert.ok(!/^…[，,。！？!?；;：:、]/.test(out), '开头没有「…。」残片')
  assert.ok(/[。！？!?；;\n…]$/.test(out), '结尾在句界或省略号收口')
  assert.ok(out.isWellFormed(), '代理对安全')
  // 起点落在标点上：cap 40 → 前留 16；hit=30 → start=14 正好是「。」
  const punctStart = '甲'.repeat(14) + '。' + '乙'.repeat(15) + '目标' + '丙'.repeat(100)
  const o2 = clipSentenceSafe(punctStart, ['目标'], 40)
  assert.ok(o2.includes('目标'), '命中词还在')
  assert.ok(!/^…[，,。！？!?；;：:、]/.test(o2), '起点跳过孤立标点')
  // emoji 代理对
  const emo = '🌊'.repeat(300) + '目标' + '🌊'.repeat(300)
  const o3 = clipSentenceSafe(emo, ['目标'], 100)
  assert.ok(o3.isWellFormed(), 'emoji 边界不切出孤立代理对')
  assert.ok(o3.includes('目标'), 'emoji 文本里命中词保留')
  // 短文本原样
  assert.equal(clipSentenceSafe('短文本', ['短'], 100), '短文本')
})

test('formatResultLines：统一单档整句收口、结果不丢（v1.0.0）', () => {
  const mk = (i) => ({ file: 'f.md', line: i + 1, text: '句子内容在这里。'.repeat(300), why: ['句子'], score: 1 })
  const rows = [0, 1, 2, 3, 4].map(mk)
  const out = formatResultLines(rows, () => 0, { maxChars: 400 })
  assert.equal(out.length, rows.length, '不丢结果')
  const bodyOf = (line) => {
    const m = line.match(/^(?:\d+\. \[[^\]]*\] )([\s\S]*?)（[^（）]*）$/)
    return m ? m[1] : line
  }
  for (const l of out) {
    const body = bodyOf(l)
    assert.ok(body.length <= 430, `单档预算 ≈400（got ${body.length}）`)
    assert.ok(/[。…]$/.test(body.trim()), `正文在句界收口（尾 ${JSON.stringify(body.slice(-3))}）`)
  }
})


// ── v1.0.0 3B：残差融合 ───────────────────────────────────────────────
test('residualMerge：强向量高分不被弱词面挤掉 + 稀缺词补强 + 时间衰减（v1.0.0）', () => {
  // ① 强向量高分：词面最大分是别的块，向量 Top1 是强命中（0.95）——不能被弱词面挤掉
  const word = [
    { file: 'a.md', line: 1, text: '弱相关', score: 0.2 },
    { file: 'a.md', line: 2, text: '词面强命中', score: 5 },
  ]
  const vec = [
    { file: 'b.md', line: 9, text: '强向量命中', score: 0.95 },
    { file: 'a.md', line: 2, text: '词面强命中', score: 0.4 },
  ]
  const out = residualMerge(word, vec, 5)
  assert.equal(out[0].line, 9, '强向量高分排第一')
  assert.ok(out[0].from.includes('vec'), 'from 标记保留')
  // ② 稀缺词面精准补强：词面分最高的块靠 Lnorm=1 的残差补上来，压过纯弱命中
  assert.ok(out.some((r) => r.line === 2), '词面强命中保留')
  const idx2 = out.findIndex((r) => r.line === 2)
  const idx1 = out.findIndex((r) => r.line === 1)
  assert.ok(idx2 < idx1, '词面强命中排在弱命中前面')
  // ③ 时间衰减：同分不同日期，旧的被半衰期压下去
  const w2 = [
    { file: 'c.md', line: 1, text: '新', score: 1 },
    { file: 'c.md', line: 2, text: '旧', score: 1 },
  ]
  const v2 = [
    { file: 'c.md', line: 1, text: '新', score: 0.5, date: '2026-12-08' },
    { file: 'c.md', line: 2, text: '旧', score: 0.5, date: '2026-01-01' },
  ]
  const out2 = residualMerge(w2, v2, 5, { halfLifeDays: 30, today: '2026-12-08' })
  assert.equal(out2[0].line, 1, '新块排前（旧块被衰减）')
  assert.ok(typeof out2[0]._res === 'number', '内部排序分 _res 存在')
  // ④ 词面独中（不在 vecResults Top-N 里）也要通过 vecScores 拿到全量余弦
  const w3 = [{ file: 'd.md', line: 5, text: '词面独中', score: 1 }]
  const out3 = residualMerge(w3, [], 5, { vecScores: new Map([['d.md:5', 0.9]]) })
  assert.ok(out3[0]._res > 0.9, `词面独中块取到真实余弦（_res=${out3[0]._res}）`)
})


// ── v0.9.4 最终收官：P2-03 / P2-01 / P2-02 ──────────────────────────────
test('cos 错维度/非有限返回 0，residualMerge 喂 NaN/Infinity 不污染排序（v0.9.4）', () => {
  assert.equal(cos([1, 0], [1]), 0, '错维度返回 0')
  assert.equal(cos(null, [1]), 0, '空值返回 0')
  assert.equal(cos([Infinity, 0], [1, 0]), 0, '非有限结果返回 0')
  assert.equal(cos([1, 0], [0, 1]), 0, '正常正交向量照常算')
  // residualMerge：vecScores 喂 Infinity / vecResults 喂 NaN，排序分必须有限
  const word = [{ file: 'a.md', line: 1, text: 'x', score: 1 }]
  const vec = [{ file: 'a.md', line: 1, text: 'x', score: NaN }]
  const out = residualMerge(word, vec, 5, { vecScores: new Map([['a.md:1', Infinity]]) })
  assert.equal(out.length, 1)
  assert.ok(Number.isFinite(out[0]._res), `NaN/Infinity 不污染排序分（got ${out[0]._res}）`)
})

test('clipSentenceSafe：识别英文句界，不切断 lib/search.js / v0.9.4（v0.9.4）', () => {
  assert.ok(isSentEnd('First. Second.', 5), '英文句号+空格算句界')
  assert.ok(!isSentEnd('lib/search.js', 3), '文件名里的点不算句界')
  assert.ok(!isSentEnd('v0.9.4', 1), '版本号里的点不算句界')
  assert.ok(!isSentEnd('3.14', 1), '小数里的点不算句界')
  const txt = 'First sentence about coffee. Second sentence about tea. Third sentence about water. '.repeat(20)
  const out = clipSentenceSafe(txt, ['Second'], 120)
  assert.ok(out.includes('Second'), '命中词保留')
  assert.ok(/[.。…]$/.test(out.trim()), '以英文句号或省略号收口')
  // 文件名/版本号不被当句界切断
  const t2 = 'x'.repeat(100) + ' lib/search.js v0.9.4 3.14 ' + 'y'.repeat(100)
  const o2 = clipSentenceSafe(t2, ['v0.9.4'], 80)
  assert.ok(o2.includes('lib/search.js'), '不切断 lib/search.js')
  assert.ok(o2.includes('v0.9.4'), '不切断 v0.9.4')
})

test('ensureChunkVectors：纯删除（missing=0）也清理过期向量键（v0.9.4）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vec-'))
  try {
    const cacheFile = join(dir, 'vectors.json')
    const c = { file: 'a.md', line: 1, text: '当前块内容' }
    const liveKey = chunkKey(c)
    const deadKey = 'a.md:9:deadbeef'
    const vecB64 = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.4]).buffer).toString('base64')
    writeFileSync(cacheFile, JSON.stringify({ model: 'x', items: { [liveKey]: vecB64, [deadKey]: vecB64 } }), 'utf8')
    const map = await ensureChunkVectors({ chunks: [c] }, cacheFile)
    assert.ok(map && map.has(liveKey), '当前块向量可用')
    const after = JSON.parse(readFileSync(cacheFile, 'utf8'))
    assert.ok(after.items[liveKey], '当前块键保留')
    assert.ok(!after.items[deadKey], '过期键被清理')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


// ── Phase 1 Commit 3：entity 索引退役后的回归 ─────────────────────────
test('BM25F anchor 仍经 entityOfChunk 正常加权（Phase 1）', () => {
  const chunks = [
    { file: 'f', line: 0, text: '〔钩子：老贺、木刻画册〕我们聊了很久，没提具体东西' + 'x'.repeat(120), date: '2026-12-01' },
    { file: 'f', line: 1, text: '今天随便聊聊，天气不错' + 'x'.repeat(120), date: '2026-12-01' },
  ]
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  // query 只出现在〔钩子〕里 → body 被剥掉，只能靠 anchor（entityOfChunk）命中
  const r = searchMemory({ chunks, df }, '老贺', 5, {})
  assert.ok(r.length >= 1 && r[0].line === 0, 'anchor 实体命中排前')
})

test('旧 SQLite 库 meta 残留 entities 键：加载不报错（Phase 1）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-ent-'))
  try {
    mkdirSync(join(dir, '日记'), { recursive: true })
    writeFileSync(join(dir, '日记', '2026-12-01.md'), '# 日记\n\n今天记一条测试内容\n', 'utf8')
    const db = join(dir, 'index.db')
    const a = loadOrBuildSqlite([dir, join(dir, '日记')], db, 2)
    assert.ok(a && a.index && Array.isArray(a.index.chunks), '首次建库正常')
    // 模拟旧版本残留的 meta entities 键
    const dbh = new DatabaseSync(db)
    dbh.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run('entities', JSON.stringify({ '旧实体': [0] }))
    dbh.close()
    const b = loadOrBuildSqlite([dir, join(dir, '日记')], db, 2)
    assert.ok(b && b.index && Array.isArray(b.index.chunks), '残留 entities 键不影响加载')
    assert.ok(!b.index.entities, '不再返回 entities 索引')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


// ── Phase 1 Commit 4：ONLY_DATE 目标态回归 ────────────────────────────
test('ONLY_DATE 目标态：dateFetch 精确直达 + 一跳 dateBoost 完好、无 _ 前缀/undefined（Phase 1）', () => {
  const chunks = [
    { file: '日记.md', line: 1, text: '2026-12-01 今天修好了灯', date: '2026-12-01' },
    { file: '重要记忆.md', line: 2, text: '2026-12-03 复查约在周四', date: '2026-12-03' },
    { file: '其他.md', line: 3, text: '2026-12-05 买菜', date: '2026-12-05' },
  ]
  const byDate = { '2026-12-01': [0], '2026-12-03': [1], '2026-12-05': [2] }
  const index = { chunks, byDate }
  // ① dateFetch 精确直达
  const got = dateFetch(index, '2026-12-03', '复查', { max: 2 })
  assert.equal(got.length, 1)
  assert.equal(got[0].line, 2, '精确命中那一天的块')
  // ② 一跳 dateBoost：查询带日期时，同日期块排序提前
  const df = {}
  for (const c of chunks) for (const g of grams(c.text).keys()) df[g] = (df[g] || 0) + 1
  const boosted = searchMemory({ chunks, df }, '2026-12-03 复查', 5, { boostDate: '2026-12-03', dateBoost: 0.1 })
  assert.ok(boosted.length >= 1)
  assert.equal(boosted[0].line, 2, 'dateBoost 命中同日期块排前')
  // ③ 返回结构干净：无 _ 前缀内部键、无 undefined 值
  for (const r of [...got, ...boosted]) {
    assert.ok(!Object.keys(r).some((k) => k.startsWith('_')), '无 _ 前缀内部键')
    assert.ok(!Object.values(r).some((v) => v === undefined), '无 undefined 值')
  }
})


// ── C-1：due_day 端到端工具流回归（apply 真实工具 + status section）──────
const makeApplyEnv = async (cfg, extra = {}) => {
  const sections = []
  const tools = []
  const sctx = {
    effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
    systemPrompt: { section: (def) => { sections.push(def); return () => {} }, context: () => () => {}, getContextOrder: () => 100 },
  }
  const wctx = { effect: () => () => {}, webServer: { register: () => () => {} } }
  const ctx = {
    on: () => () => {},
    effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
    inject: (deps, cb) => {
      if (deps.includes('systemPrompt')) cb(sctx)
      else if (deps.includes('webServer')) cb(wctx)
    },
    tools: { register: (t) => { tools.push(t) } },
    workingDirectory: { get: () => '' },
    logger: { info: () => {}, warn: () => {} },
  }
  await apply(ctx, { workspace: cfg.workspace, memoryDir: cfg.memoryDir, autoExportChat: false, chatExportDir: join(cfg.memoryDir, '对话记录'), ...extra })
  const tool = (name) => tools.find((t) => t.name === name)
  const statusSec = sections.find((sec) => sec.name === 'memory-keeper:status')
  return {
    save: (args) => tool('memory_save').execute(args),
    status: () => statusSec.text({}),
  }
}

test('C-1 e2e ①：到期当天 fact+slot 双路径展示，重启后去重不刷屏', async () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    const a = await makeApplyEnv(cfg)
    await a.save({ kind: 'fact', text: '今天去医院复查', due: today })
    await a.save({ kind: 'slot', key: '交房租', subkind: '到期', due: today, text: '今天交房租' })
    const txt1 = await a.status()
    assert.ok(txt1.includes('今天去医院复查'), 'fact 进事实到期')
    assert.ok(txt1.includes('### 今天到期'), '有今天到期块')
    assert.ok(txt1.includes('今天交房租'), 'slot 进今天到期')
    // 模拟重启：同目录重新 apply
    const b = await makeApplyEnv(cfg)
    const txt2 = await b.status()
    assert.ok(!txt2.includes('### 今天到期'), '重启后今天到期不再出现（_due_reminded 去重）')
    assert.ok(!txt2.includes('今天去医院复查'), 'fact 已提醒过不再重复（_reminders 去重）')
    // 落盘文件存在
    assert.ok(existsSync(join(cfg.memoryDir, '_due_reminded.json')), '_due_reminded.json 已写')
    assert.ok(existsSync(join(cfg.memoryDir, '_reminders.json')), '_reminders.json 已写')
  } finally { clean(cfg) }
})

test('C-1 e2e ②：提前提醒（+1~7 天）与约略日期进待确认，>7 天不弹', async () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    const a = await makeApplyEnv(cfg)
    await a.save({ kind: 'fact', text: '明天开会', due: dayShift(today, 1) })
    await a.save({ kind: 'fact', text: '五天后体检', due: dayShift(today, 5) })
    await a.save({ kind: 'fact', text: '九天后出游', due: dayShift(today, 9) })
    await a.save({ kind: 'fact', text: '大概后天交材料', due: dayShift(today, 2), precision: '约略' })
    const txt = await a.status()
    assert.ok(txt.includes('明天开会'), '+1 天进事实到期')
    assert.ok(txt.includes('五天后体检'), '+5 天进事实到期')
    assert.ok(!txt.includes('九天后出游'), '>7 天不提前弹')
    assert.ok(txt.includes('事实待确认') && txt.includes('大概后天交材料'), '约略进事实待确认')
  } finally { clean(cfg) }
})

test('C-1 e2e ③：已处理事实在事实到期/逾期/今天到期全视图不再提醒', async () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    writeFileSync(join(cfg.memoryDir, '事实行.md'), [
      `- **${today}** · 今天复查 〔事实:F1〕〔到期:${today}〕〔状态:已处理〕`,
      `- **${dayShift(today, -1)}** · 昨天的事 〔事实:F2〕〔到期:${dayShift(today, -1)}〕〔状态:已处理〕`,
    ].join('\n') + '\n', 'utf8')
    const a = await makeApplyEnv(cfg)
    const txt = await a.status()
    assert.ok(!txt.includes('今天复查'), '事实到期不再显示已处理')
    assert.ok(!txt.includes('昨天的事'), '事实逾期不再显示已处理')
    assert.ok(!txt.includes('### 今天到期'), '今天到期不再显示已处理')
  } finally { clean(cfg) }
})

test('C-1 e2e ④：已取代事实（replaces）首扫即消失、新行按新日期展示', async () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    const a = await makeApplyEnv(cfg)
    await a.save({ kind: 'fact', text: '周三复查', due: today })
    await a.save({ kind: 'fact', text: '改到明天复查', due: dayShift(today, 1), replaces: '周三复查' })
    // 首扫（未预消费 _due_reminded.json）：旧行已取代，scanDueToday 必须为 0
    const dueList = scanDueToday(cfg.memoryDir, today)
    assert.equal(dueList.length, 0, 'scanDueToday 不返回已取代行')
    const txt = await a.status()
    assert.ok(!txt.includes('周三复查'), '旧行消失')
    assert.ok(!txt.includes('### 今天到期'), '今天到期块不出现')
    assert.ok(txt.includes('改到明天复查'), '新行按新日期展示')
  } finally { clean(cfg) }
})

test('C-1 e2e ⑤：逾期 fact 保留在事实逾期；过期 slot 退场（当天保留）', async () => {
  const cfg = makeCfg()
  try {
    const today = localDate()
    const a = await makeApplyEnv(cfg)
    await a.save({ kind: 'fact', text: '过期复查', due: dayShift(today, -2) })
    await a.save({ kind: 'slot', key: '旧交办', subkind: '到期', due: dayShift(today, -1), text: '旧交办' })
    await a.save({ kind: 'slot', key: '今天办', subkind: '到期', due: today, text: '今天办' })
    const txt = await a.status()
    assert.ok(txt.includes('事实逾期') && txt.includes('过期复查'), '逾期 fact 保留')
    assert.ok(!txt.includes('旧交办'), '过期 slot 退场')
    assert.ok(txt.includes('今天办'), '当天 slot 仍保留')
  } finally { clean(cfg) }
})

test('C-1 e2e ⑥：时区与跨年边界（localDate/dayShift/parseFacts days）', () => {
  assert.match(localDate(), /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(dayShift('2026-12-31', 1), '2027-01-01', '跨年 +1 天')
  assert.equal(dayShift('2027-01-01', -1), '2026-12-31', '跨年 -1 天')
  const dir = mkdtempSync(join(tmpdir(), 'cross-'))
  try {
    writeFileSync(join(dir, '事实行.md'), '- **2026-12-20** · 跨年复查 〔事实:F9〕〔到期:2027-01-02〕\n', 'utf8')
    const facts = parseFacts(dir, '2026-12-31')
    assert.equal(facts.length, 1)
    assert.equal(facts[0].days, 2, '跨年 days = 2')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


// ── C-2：WARN 去重与安全透出 ─────────────────────────────────────────
test('C-2 markNotified 返回 boolean：正常 true、写盘失败 false', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mark-'))
  try {
    assert.equal(markNotified(dir, ['F1'], '2026-12-09'), true, '正常写盘返回 true')
    const bad = join(dir, 'no-such-dir', 'sub')
    assert.equal(markNotified(bad, ['F1'], '2026-12-09'), false, '目录不存在写失败返回 false')
    assert.equal(markNotified(dir, [], '2026-12-09'), true, '空 ids 返回 true')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('C-2 损坏向量缓存触发 WARN（文件存在但解析失败）且去重', () => {
  resetWarn()
  const dir = mkdtempSync(join(tmpdir(), 'veccorrupt-'))
  try {
    const f = join(dir, 'vectors.json')
    writeFileSync(f, '{bad json', 'utf8')
    const logs = []
    const logger = (lvl, msg) => logs.push({ lvl, msg })
    loadVectorCache(f, logger)
    assert.equal(logs.length, 1, '损坏触发一次 WARN')
    assert.equal(logs[0].lvl, 'WARN')
    assert.ok(logs[0].msg.includes('vec-read'), 'WARN 带 operation')
    assert.ok(logs[0].msg.includes('vectors.json'), 'WARN 带文件基名')
    assert.ok(!logs[0].msg.includes(dir), 'WARN 不含完整路径')
    loadVectorCache(f, logger)
    assert.equal(logs.length, 1, '同签名去重不刷屏')
  } finally { rmSync(dir, { recursive: true, force: true }); resetWarn() }
})

test('C-2 warnOnce 同签名只告警一次，恢复后 clearWarn 可复报', () => {
  resetWarn()
  const logs = []
  const logger = (lvl, msg) => { if (lvl === 'WARN') logs.push(msg) }
  const p1 = { operation: 'op', file: 'file', errorType: 'x', errorCode: 'E1' }
  assert.equal(warnOnce('op|file|E1', p1, logger), true, '首次告警')
  assert.equal(warnOnce('op|file|E1', p1, logger), false, '同签名第二次不告警')
  assert.equal(logs.length, 1, '只记一条')
  warnOnce('op|file|E2', { ...p1, errorCode: 'E2' }, logger)
  assert.equal(logs.length, 2, '不同签名各报一次')
  clearWarn('op|file|E1')
  warnOnce('op|file|E1', p1, logger)
  assert.equal(logs.length, 3, '清除后可复报')
  // 结构化字段与 errorType/errorCode 提取
  assert.equal(errorCodeOf({ code: 'ENOENT' }), 'ENOENT')
  assert.equal(errorCodeOf({ message: 'SQLITE_CANTOPEN: unable' }), 'SQLITE')
  assert.equal(errorTypeOf({ message: 'EACCES: permission denied' }), 'permission')
  resetWarn()
})

test('C-2 /api/state vector 白名单：无 undefined、无 _ 前缀、无路径/Key', async () => {
  const cfg = makeCfg()
  try {
    const sections = []
    const tools = []
    const handlers = []
    const sctx = {
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      systemPrompt: { section: (def) => { sections.push(def); return () => {} }, context: () => () => {}, getContextOrder: () => 100 },
    }
    const wctx = { effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } }, webServer: { register: (route) => { handlers.push(route); return () => {} } } }
    const ctx = {
      on: () => () => {},
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      inject: (deps, cb) => {
        if (deps.includes('systemPrompt')) cb(sctx)
        else if (deps.includes('webServer')) cb(wctx)
      },
      tools: { register: (t) => { tools.push(t) } },
      workingDirectory: { get: () => '' },
      logger: { info: () => {}, warn: () => {} },
    }
    await apply(ctx, { workspace: cfg.workspace, memoryDir: cfg.memoryDir, autoExportChat: false, chatExportDir: join(cfg.memoryDir, '对话记录') })
    const h = handlers.find((x) => x.path === '/memory-keeper/api/state')
    assert.ok(h, 'api/state 已注册')
    let body = ''
    const res = { writeHead: () => {}, end: (s) => { body = s } }
    h.handler({ method: 'GET', url: '/memory-keeper/api/state' }, res)
    const j = JSON.parse(body)
    assert.ok(j.ok, '返回 ok')
    assert.ok(j.vector && typeof j.vector === 'object', '含 vector 对象')
    const allowed = new Set(['enabled', 'available', 'degraded', 'errorType', 'errorCode'])
    for (const k of Object.keys(j.vector)) assert.ok(allowed.has(k), `白名单外字段: ${k}`)
    for (const [k, v] of Object.entries(j.vector)) {
      assert.ok(v !== undefined, `${k} 不为 undefined`)
      if (typeof v === 'string') assert.ok(!v.includes(cfg.memoryDir) && !/^[A-Za-z]:\\/.test(v), `${k} 不含路径`)
    }
    const raw = JSON.stringify(j.vector)
    assert.ok(!/api[_-]?key|token|secret/i.test(raw), '无 Key/token 字段')
    assert.ok(!raw.includes('\\\\'), '无目录分隔路径')
  } finally { clean(cfg) }
})


// ── C-3：全角冒号 / WARN 恢复生命周期 / 向量状态生命周期 ──────────────
test('C-3 scanDueToday 认 ASCII 与全角〔状态:已处理〕', () => {
  const dir = mkdtempSync(join(tmpdir(), 'done-a-'))
  try {
    const today = '2026-12-09'
    writeFileSync(join(dir, '事实行.md'), [
      `- **${today}** · ASCII已处理 〔事实:A1〕〔到期:${today}〕〔状态:已处理〕`,
      `- **${today}** · 全角已处理 〔事实:A2〕〔到期:${today}〕〔状态：已处理〕`,
      `- **${today}** · 正常事项 〔事实:A3〕〔到期:${today}〕〔状态:现行〕`,
    ].join('\n') + '\n', 'utf8')
    const out = scanDueToday(dir, today)
    assert.equal(out.length, 1, '只留正常那条')
    assert.ok(out[0].text.includes('正常事项'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('C-3 缓存损坏→恢复→再损坏：持续损坏只 1 次，恢复后复报', () => {
  resetWarn()
  const dir = mkdtempSync(join(tmpdir(), 'vecrec-'))
  try {
    const f = join(dir, 'vectors.json')
    const logs = []
    const logger = (lvl, msg) => { if (lvl === 'WARN') logs.push(msg) }
    writeFileSync(f, '{bad', 'utf8')
    loadVectorCache(f, logger)
    loadVectorCache(f, logger)
    assert.equal(logs.length, 1, '持续损坏只报 1 次')
    writeFileSync(f, JSON.stringify({ model: 'x', items: {} }), 'utf8')
    loadVectorCache(f, logger) // 恢复成功 → clearWarnPrefix
    writeFileSync(f, '{bad2', 'utf8')
    loadVectorCache(f, logger)
    assert.equal(logs.length, 2, '恢复后再损坏复报')
  } finally { rmSync(dir, { recursive: true, force: true }); resetWarn() }
})

test('C-3 向量状态：失败→恢复→再失败（available/degraded/error 与复报）', async () => {
  resetWarn()
  try {
    // 单元层状态机
    __setVectorStateForTest({ lastError: 'certificate has expired' })
    let vs = vectorStatus()
    assert.equal(vs.available, false, '失败 available=false')
    assert.equal(vs.error, 'certificate has expired')
    __setVectorStateForTest({ lastError: null })
    vs = vectorStatus()
    assert.equal(vs.available, true, '恢复 available=true')
    assert.equal(vs.error, null, '恢复 error=null')
    // /api/state 透出（失败态 → 恢复态）
    const cfg = makeCfg()
    try {
      __setVectorStateForTest({ lastError: 'EACCES: permission denied' })
      const handlers = []
      const sctx = {
        effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
        systemPrompt: { section: (def) => () => {}, context: () => () => {}, getContextOrder: () => 100 },
      }
      const wctx = { effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } }, webServer: { register: (route) => { handlers.push(route); return () => {} } } }
      const ctx = {
        on: () => () => {},
        effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
        inject: (deps, cb) => {
          if (deps.includes('systemPrompt')) cb(sctx)
          else if (deps.includes('webServer')) cb(wctx)
        },
        tools: { register: () => {} },
        workingDirectory: { get: () => '' },
        logger: { info: () => {}, warn: () => {} },
      }
      await apply(ctx, { workspace: cfg.workspace, memoryDir: cfg.memoryDir, autoExportChat: false, chatExportDir: join(cfg.memoryDir, '对话记录') })
      const h = handlers.find((x) => x.path === '/memory-keeper/api/state')
      const call = () => {
        let body = ''
        h.handler({ method: 'GET', url: '/memory-keeper/api/state' }, { writeHead: () => {}, end: (s) => { body = s } })
        return JSON.parse(body)
      }
      const j1 = call()
      assert.equal(j1.vector.available, false, '失败态 available=false')
      assert.equal(j1.vector.degraded, true, 'degraded=true')
      assert.equal(j1.vector.errorType, 'permission', 'errorType 归类为 permission')
      assert.ok(j1.vector.errorCode, 'errorCode 非空')
      __setVectorStateForTest({ lastError: null })
      const j2 = call()
      assert.equal(j2.vector.available, true, '恢复 available=true')
      assert.equal(j2.vector.degraded, false, 'degraded=false')
      assert.equal(j2.vector.errorType, 'none')
      assert.equal(j2.vector.errorCode, '')
    } finally { clean(cfg) }
    // 复报：恢复后 clearWarnPrefix，再失败能再报
    const logs = []
    const logger = (lvl, msg) => { if (lvl === 'WARN') logs.push(msg) }
    __setVectorStateForTest({ lastError: 'boom' })
    const vs2 = vectorStatus()
    const code = vs2.error ? errorCodeOf(vs2.error) : 'UNUSED'
    const sig = `vector-degraded|memory_search|${code}`
    warnOnce(sig, { operation: 'vector-degraded', file: 'memory_search', errorType: 'degraded', errorCode: code }, logger)
    assert.equal(logs.length, 1, '首次失败告警')
    warnOnce(sig, { operation: 'vector-degraded', file: 'memory_search', errorType: 'degraded', errorCode: code }, logger)
    assert.equal(logs.length, 1, '持续失败去重')
    clearWarnPrefix('vector-degraded|')
    warnOnce(sig, { operation: 'vector-degraded', file: 'memory_search', errorType: 'degraded', errorCode: code }, logger)
    assert.equal(logs.length, 2, '恢复后再次失败复报')
  } finally {
    __setVectorStateForTest({ lastError: null })
    resetWarn()
  }
})


// ── 括号动作判定：技术括号不误报 ─────────────────────────────────────
test('hasActionParen：技术括号不误报，动作括号与混合文本命中（v0.9.4）', () => {
  // 技术/注脚括号 → false
  assert.equal(hasActionParen('本次净减（净减 72）'), false, '数字括号不算动作')
  assert.equal(hasActionParen('改了（`lib/search.js:505` 未动）'), false, '代码路径/冒号不算动作')
  assert.equal(hasActionParen('BM25F（BM25F anchor）'), false, '连续英文不算动作')
  assert.equal(hasActionParen('还没推（未推）'), false, '2 字不够 3 字下限，不算动作')
  // 通用动作括号 → true（不依赖人设词表）
  assert.equal(hasActionParen('（扶了扶眼镜）'), true)
  assert.equal(hasActionParen('（尾巴一甩）'), true)
  // 混合：技术 + 动作 → true（只要一个命中）
  assert.equal(hasActionParen('净减（净减 72）之后（尾巴一甩）'), true)
})


// ── 检索归属标注：日记按节名、对话记录按工作区 ──────────────────────
test('sectionOf/whoOf：日记按 ## 节名、对话记录按工作区 slug（v0.9.4）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'who-'))
  try {
    const f = join(dir, '2026-12-09.md')
    writeFileSync(f, '# 2026-12-09\n\n## 大肥鱼\n\n大肥鱼写的第一段。\n\n## 小肥鱼\n\n小肥鱼写的一段。\n', 'utf8')
    assert.equal(sectionOf(f, 5), '大肥鱼', '大肥鱼节')
    assert.equal(sectionOf(f, 9), '小肥鱼', '小肥鱼节')
    assert.equal(sectionOf(f, 1), null, '节标题前不算归属')
    // whoOf：日记节名（只认 names）
    assert.equal(whoOf({ file: f, line: 5 }, { names: ['大肥鱼', '小肥鱼'] }), '大肥鱼')
    assert.equal(whoOf({ file: f, line: 5 }, { names: ['小肥鱼'] }), null, 'names 之外不标')
    assert.equal(whoOf({ file: f, line: 5 }, { names: [] }), null, '无名单不标普通 ## 标题')
    // 对话记录按工作区 slug
    const chatFile = 'E:\\对话记录\\qq-chats\\2026-12\\2026-12-09.md'
    assert.equal(whoOf({ file: chatFile, line: 1 }, { chatWho: { 'qq-chats': '小肥鱼' } }), '小肥鱼')
    assert.equal(whoOf({ file: chatFile, line: 1 }, { chatWho: {} }), null, '未知工作区不标')
    assert.equal(whoOf({ file: 'E:\\对话记录\\QQ-Chats\\2026-12\\x.md', line: 1 }, { chatWho: { 'qq-chats': '小肥鱼' } }), '小肥鱼', '大写目录名匹配小写 slug')
    // formatResultLines 渲染归属
    const lines = formatResultLines([{ file: f, line: 5, text: '大肥鱼写的第一段。', why: ['第一段'], score: 1 }], () => 0, { names: ['大肥鱼', '小肥鱼'] })
    assert.ok(lines[0].includes('〔大肥鱼〕'), '渲染带〔大肥鱼〕标记')
    // 文件追加新节后 sectionOf 立刻识别（缓存键带 mtime|size 指纹）
    writeFileSync(f, '# 2026-12-09\n\n## 大肥鱼\n\n大肥鱼写的第一段。\n\n## 小肥鱼\n\n小肥鱼写的一段。\n\n## 新节\n\n新内容。\n', 'utf8')
    assert.equal(sectionOf(f, 12), '新节', '追加后立刻识别新节（无脏缓存）')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})


test('检索归属集成：personas 循环 + memory_search 的 who 字段与 JSON 契约（v0.9.4）', async () => {
  const cfg = makeCfg()
  try {
    mkdirSync(join(cfg.workspace, '日记', '2026-12'), { recursive: true })
    writeFileSync(join(cfg.workspace, '日记', '2026-12', '2026-12-10.md'), '## 甲\n\n今天整理了插件检索。\n', 'utf8')
    const tools = []
    const sections = []
    const sctx = {
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      systemPrompt: { section: (def) => { sections.push(def); return () => {} }, context: () => () => {}, getContextOrder: () => 100 },
    }
    const wctx = { effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } }, webServer: { register: () => () => {} } }
    const ctx = {
      on: () => () => {},
      effect: (fn) => { const d = fn(); return () => { try { d && d() } catch { /* ignore */ } } },
      inject: (deps, cb) => {
        if (deps.includes('systemPrompt')) cb(sctx)
        else if (deps.includes('webServer')) cb(wctx)
      },
      tools: { register: (t) => { tools.push(t) } },
      workingDirectory: { get: () => '' },
      logger: { info: () => {}, warn: () => {} },
    }
    // 多鱼配置：personas 非空 → 真正走进 chatWho/personaWhoNames 循环（TDZ 会被这里挡住）
    await apply(ctx, {
      workspace: cfg.workspace,
      memoryDir: cfg.memoryDir,
      autoExportChat: false,
      chatExportDir: join(cfg.memoryDir, '对话记录'),
      embeddingEnabled: false,
      personas: [{ id: 'a', name: '甲', workspace: cfg.workspace }],
    })
    const tool = tools.find((t) => t.name === 'memory_search')
    assert.ok(tool, 'memory_search 已注册（personas 启动未崩）')
    const r = await tool.execute({ query: '整理了插件' })
    const j = JSON.parse(JSON.stringify(r))
    assert.ok(Array.isArray(j.results), 'results 是数组')
    for (const item of j.results) {
      assert.ok(!Object.keys(item).some((k) => k.startsWith('_')), '结果无 _ 内部键')
      assert.ok(!Object.values(item).some((v) => v === undefined), '结果无 undefined')
      if (String(item.file).includes('日记')) assert.equal(item.who, '甲', '日记 ## 甲 节归属甲')
    }
    if (j.results.length) assert.ok(String(r.text).includes('〔甲〕'), '渲染带〔甲〕归属')
  } finally { clean(cfg) }
})

test('writeFact 事实 ID 超过 99 自动进位且 parseFacts 能读三位 ID（GitHub #2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fact-id100-'))
  try {
    const file = join(dir, '事实行.md')
    writeFileSync(file, '- **2026-12-20** · 预置 〔事实:F261220-99〕\n', 'utf8')
    const r1 = writeFact(file, { text: '第一百条', date: '2026-12-20' })
    assert.equal(r1.id, 'F261220-100', '99 之后应生成 F261220-100')
    const r2 = writeFact(file, { text: '第一百零一条', date: '2026-12-20' })
    assert.equal(r2.id, 'F261220-101', '100 之后应生成 F261220-101')
    const txt = readFileSync(file, 'utf8')
    assert.equal((txt.match(/〔事实:F261220-100〕/g) || []).length, 1, '100 不重复生成')
    const facts = parseFacts(dir, '2026-12-20')
    assert.ok(facts.some((x) => x.id === 'F261220-100'), 'parseFacts 能读三位 ID')
    assert.ok(facts.some((x) => x.id === 'F261220-101'), 'parseFacts 能读三位 ID')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('writeFact replaces 用三位 ID 精确匹配，不误伤子串（GitHub #2）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fact-rep100-'))
  try {
    const file = join(dir, '事实行.md')
    writeFileSync(file, [
      '- **2026-12-20** · 十 〔事实:F261220-10〕',
      '- **2026-12-20** · 一百 〔事实:F261220-100〕',
      '- **2026-12-20** · 一千 〔事实:F261220-1000〕',
    ].join('\n') + '\n', 'utf8')
    const r = writeFact(file, { text: '改到新版本', date: '2026-12-20', replaces: 'F261220-100' })
    assert.ok(r.ok && r.replaced === 1, '只精确替换 F261220-100 一行')
    const lines = readFileSync(file, 'utf8').split('\n')
    assert.ok(lines.find((l) => l.includes('〔事实:F261220-100〕')).includes('已取代'), 'F261220-100 被标已取代')
    assert.ok(!lines.find((l) => l.includes('〔事实:F261220-1000〕')).includes('已取代'), 'F261220-1000 不被误伤')
    assert.ok(!lines.find((l) => l.includes('〔事实:F261220-10〕')).includes('已取代'), 'F261220-10 不被误伤')
    // 子串前缀 F261220-10 也不能命中 F261220-100
    const r2 = writeFact(file, { text: '再改', date: '2026-12-20', replaces: 'F261220-10' })
    assert.ok(r2.ok && r2.replaced === 1, '精确命中 F261220-10 一行')
    const lines2 = readFileSync(file, 'utf8').split('\n')
    assert.ok(lines2.find((l) => l.includes('〔事实:F261220-10〕')).includes('已取代'), 'F261220-10 被标已取代')
    assert.ok(!lines2.find((l) => l.includes('〔事实:F261220-1000〕')).includes('已取代'), 'F261220-1000 仍未被误伤')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
