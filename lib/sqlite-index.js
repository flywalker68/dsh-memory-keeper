// SQLite 索引层（2026-12-01 加）：替代 memory-index.json 的全量 JSON 读写
// 原则：md 是唯一事实源；本模块只做「可重建索引」——db 删了从 md 重建，零损失。
// 版本 1：**全量重建 + 读库**（fingerprint 一致直接读 db；不一致全量重建写 db）。
// 增量优化（逐文件）留给后续——先保证正确性和「db 可重建」。
import { readFileSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildIndex, sourceFingerprint, INDEX_SCHEMA_VERSION, grams, entityIndexOf, dateIndexOf, buildEntityGraph, CHAT_INDEX_DAYS } from './search.js';

const SCHEMA = 3; // SQLite 表结构版本（独立于 INDEX_SCHEMA_VERSION）；v2 meta 存 entities/byDate；v3 chunks 加 carry 列

function openDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file TEXT NOT NULL, line INTEGER NOT NULL,
      text TEXT NOT NULL, date TEXT, source TEXT, carry TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file);
  `);
  // v3 迁移：旧库的 chunks 没有 carry 列（ALTER 幂等：列已存在会抛错，忽略即可）
  try { db.exec('ALTER TABLE chunks ADD COLUMN carry TEXT'); } catch { /* 已有该列 */ }
  return db;
}

function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}
function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

/** 从 chunk 列表算 df（每个 bigram 出现在多少块里）——与 search.js 内部 dfOfChunks 等价 */
function dfOfChunks(chunks) {
  const df = {};
  for (const c of chunks) {
    const g = grams((c.text || '') + (c.carry ? ' ' + c.carry : ''))
    for (const k of new Set(g.keys())) df[k] = (df[k] ?? 0) + 1
  }
  return df
}

function readIndexFromDb(db) {
  const rows = db.prepare('SELECT file, line, text, date, source, carry FROM chunks ORDER BY id').all();
  const chunks = rows.map((r) => {
    const c = { file: r.file, line: r.line, text: r.text };
    if (r.date) c.date = r.date;
    if (r.source) c.source = r.source;
    if (r.carry) c.carry = r.carry;
    return c;
  });
  // 实体/日期/共现图优先读 meta（v2 存了）；旧库没有就从 chunks 现补——否则缓存命中后这些路永远空
  let entities = null
  let byDate = null
  let entityGraph = null
  try {
    const e = getMeta(db, 'entities')
    const b = getMeta(db, 'byDate')
    const g = getMeta(db, 'entityGraph')
    if (e) entities = JSON.parse(e)
    if (b) byDate = JSON.parse(b)
    if (g) entityGraph = JSON.parse(g)
  } catch { /* ignore，走现算 */ }
  if (!entities) entities = entityIndexOf(chunks)
  if (!byDate) byDate = dateIndexOf(chunks)
  if (!entityGraph) entityGraph = buildEntityGraph(chunks, entities)
  // perFile：nearbyExpand / expandNearby 需要「按文件分组的块」，缓存命中后也要有（否则实验开关读缓存就失效）
  const perFile = {}
  for (const c of chunks) {
    if (!perFile[c.file]) perFile[c.file] = { size: 0, mtime: 0, chunks: [] }
    perFile[c.file].chunks.push(c)
  }
  return { builtAt: Date.now(), chunks, df: dfOfChunks(chunks), entities, byDate, entityGraph, perFile };
}

function writeIndexToDb(db, index, fp) {
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM chunks');
    const ins = db.prepare('INSERT INTO chunks (file, line, text, date, source, carry) VALUES (?, ?, ?, ?, ?, ?)');
    for (const c of index.chunks) ins.run(c.file, c.line, c.text, c.date ?? null, c.source ?? null, c.carry ?? null);
    setMeta(db, 'fingerprint', fp);
    setMeta(db, 'indexSchema', INDEX_SCHEMA_VERSION);
    setMeta(db, 'sqliteSchema', SCHEMA);
    // 实体/日期/共现图（派生数据）存 meta：读库时免重算
    try { setMeta(db, 'entities', JSON.stringify(index.entities || {})) } catch { /* ignore */ }
    try { setMeta(db, 'byDate', JSON.stringify(index.byDate || {})) } catch { /* ignore */ }
    try { setMeta(db, 'entityGraph', JSON.stringify(index.entityGraph || {})) } catch { /* ignore */ }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK') } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 从 SQLite 加载/重建索引。与 loadOrBuild 同接口：{ index, rebuilt }
 * - fingerprint + schema 一致 → 只从 db 读（快）
 * - 否则 → buildIndex 全量重建 → 写 db
 * - db 不可用 → 回退 buildIndex（不写 db）
 */
export function loadOrBuildSqlite(dirs, dbPath, recentChatDays = CHAT_INDEX_DAYS) {
  const fp = sourceFingerprint(dirs, recentChatDays);
  let db = null;
  try { db = openDb(dbPath); } catch { db = null; }
  if (!db) {
    return { index: buildIndex(dirs, recentChatDays), rebuilt: true, backend: 'fallback' };
  }
  try {
    const sameSchema = getMeta(db, 'sqliteSchema') === String(SCHEMA)
      && getMeta(db, 'indexSchema') === String(INDEX_SCHEMA_VERSION);
    const sameFp = getMeta(db, 'fingerprint') === fp;
    if (sameSchema && sameFp) {
      return { index: readIndexFromDb(db), rebuilt: false, backend: 'sqlite' };
    }
    const full = buildIndex(dirs, recentChatDays);
    writeIndexToDb(db, full, fp);
    return { index: full, rebuilt: true, backend: 'sqlite' };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}

/** 只读 db 校验（测试/诊断用） */
export function inspectSqliteIndex(dbPath) {
  if (!existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath);
  try {
    const count = db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n;
    return {
      fingerprint: getMeta(db, 'fingerprint'),
      indexSchema: getMeta(db, 'indexSchema'),
      sqliteSchema: getMeta(db, 'sqliteSchema'),
      chunkCount: count,
    };
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }
}
