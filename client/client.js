// dsh-memory-keeper · 网页半边：侧栏「🐟 记忆」+ 管理面板
// 只读宿主半边的 /memory-keeper/api/*，不写记忆、不碰会话。

window.__ModuleLoader__.load({
  id: 'dsh-memory-keeper',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { useState, useEffect, useRef } = React
    const h = React.createElement
    const PANEL_ID = 'memory-keeper'
    const API = '/memory-keeper/api'
    const inject = ['slots']

    const CSS = `
.mk-root{height:100%;overflow:auto;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2328);
  padding:var(--dsh-frame-top-clearance,24px) 0 40px;box-sizing:border-box;font-size:13px;line-height:1.6;
  font-family:var(--dsh-font-family-ui,inherit)}
.mk-wrap{max-width:880px;margin:0 auto;padding:0 24px}
.mk-hero{display:flex;align-items:center;gap:14px;padding:16px 18px;border-radius:14px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));
  background:var(--dsw-alias-bg-layer-1,#fff);margin-bottom:14px}
.mk-card{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:12px;padding:14px 16px;margin-bottom:12px;background:var(--dsw-alias-bg-layer-1,#fff)}
.mk-card h3{margin:0 0 8px;font-size:13px;font-weight:600}
.mk-row{display:flex;justify-content:space-between;gap:12px;padding:4px 0;border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.mk-row:last-child{border-bottom:0}
.mk-k{color:var(--dsw-alias-label-secondary,#57606a);flex:0 0 auto}
.mk-v{text-align:right;word-break:break-all}
.mk-muted{color:var(--dsw-alias-label-tertiary,#8b949e)}
.mk-btn{padding:6px 12px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));
  background:var(--dsw-alias-bg-layer-2,#f6f8fa);color:inherit;font:inherit;cursor:pointer;white-space:nowrap}
.mk-btn:hover{background:var(--dsw-alias-bg-layer-1,#fff)}
.mk-input{width:100%;box-sizing:border-box;padding:8px 12px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));
  background:var(--dsw-alias-bg-layer-2,#f6f8fa);color:inherit;font:inherit;outline:none}
.mk-input:focus{border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.3))}
.mk-item{padding:8px 0;border-bottom:1px dashed var(--dsw-alias-border-l1,rgba(0,0,0,.06))}
.mk-item:last-child{border-bottom:0}
.mk-meta{display:flex;gap:10px;flex-wrap:wrap;color:var(--dsw-alias-label-tertiary,#8b949e);font-size:12px;margin-bottom:2px}
.mk-badge{display:inline-block;padding:0 6px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f6f8fa);font-size:11px}
.mk-ok{color:#1a7f37}
.mk-warn{color:#bf8700}
.mk-bad{color:#cf222e}
.mk-none{color:var(--dsw-alias-label-tertiary,#8b949e);padding:6px 0}
.mk-tabs{display:flex;gap:4px;margin:0 0 12px;padding:4px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,#f6f8fa);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08))}
.mk-tab{flex:1;padding:8px 10px;border:0;border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary,#57606a);font:inherit;font-size:12.5px;cursor:pointer}
.mk-tab:hover{background:var(--dsw-alias-bg-layer-1,#fff)}
.mk-tab.on{background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,.06)}
.mk-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px}
.mk-stat{border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));border-radius:12px;padding:12px 14px;background:var(--dsw-alias-bg-layer-1,#fff)}
.mk-stat .n{font-size:22px;font-weight:650;font-variant-numeric:tabular-nums;line-height:1.15}
.mk-stat .u{font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary,#8b949e);margin-left:2px}
.mk-stat .k{font-size:12px;color:var(--dsw-alias-label-secondary,#57606a);margin-top:3px}
.mk-chips{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap;align-items:center}
.mk-chip{padding:4px 11px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));background:transparent;font:inherit;font-size:12px;cursor:pointer;color:var(--dsw-alias-label-secondary,#57606a)}
.mk-chip:hover{background:var(--dsw-alias-bg-layer-2,#f6f8fa)}
.mk-chip.on{background:var(--dsw-alias-bg-layer-2,#f6f8fa);color:inherit;border-color:var(--dsw-alias-border-l2,rgba(0,0,0,.28));font-weight:600}
.mk-badge.who-0{background:rgba(59,91,219,.13);color:#4c6ef5}
.mk-badge.who-1{background:rgba(214,51,108,.13);color:#d6336c}
.mk-badge.who-2{background:rgba(16,185,129,.13);color:#0ca678}
.mk-badge.who-3{background:rgba(180,83,9,.13);color:#b45309}
.mk-w100{border-left:3px solid #f59f00;padding-left:12px}
`

    let injected = false
    function injectStyles() {
      if (injected) return
      injected = true
      const s = document.createElement('style')
      s.setAttribute('data-memory-keeper', '')
      s.textContent = CSS
      document.head.appendChild(s)
    }

    function MkIcon() {
      return h('span', { style: { fontSize: 15 } }, '🐟')
    }

    function fmtTime(ms) {
      if (!ms) return ''
      return new Date(ms).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    }

    function MkPage() {
      injectStyles()
      const [data, setData] = useState(null)
      const [err, setErr] = useState('')
      const [q, setQ] = useState('')
      const [results, setResults] = useState(null)
      const [searching, setSearching] = useState(false)
      const [at, setAt] = useState(0)
      const [tun, setTun] = useState(null)
      const [tunMsg, setTunMsg] = useState('')
      const [dirMsg, setDirMsg] = useState('')
      const [dirInput, setDirInput] = useState('')
      const [imp, setImp] = useState(null)
      const [tab, setTab] = useState('overview')
      const [chats, setChats] = useState(null)
      const [chatsBusy, setChatsBusy] = useState(false)
      const loadChats = () => {
        fetch(API + '/chats', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { if (j && j.ok) setChats(j) })
          .catch(() => { /* ignore */ })
      }
      const saveChatsTun = (patch) => {
        setChatsBusy(true)
        fetch(API + '/tunables', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(patch) })
          .then(r => r.json())
          .then(j => { if (j && j.ok) { loadChats(); setDirMsg('已保存') } else setDirMsg('保存失败：' + ((j && j.error) || '未知')) })
          .catch(e => setDirMsg('保存失败：' + e.message))
          .finally(() => setChatsBusy(false))
      }
      const [qwen, setQwen] = useState(null)
      const [keyInput, setKeyInput] = useState('')
      const [qwenMsg, setQwenMsg] = useState('')
      const [impQ, setImpQ] = useState('')

      const load = () => {
        fetch(API + '/state', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { setData(j); setErr(''); setAt(Date.now()) })
          .catch(e => setErr('连不上插件：' + e.message))
      }
      // 打开面板时跑一次就够：以前每 5 秒轮询，等于面板开着就一直重建状态卡（扫目录、读 7 天导出）。
      // 要看最新的，点右上角「↻ 刷新」。
      const loadTun = () => {
        fetch(API + '/tunables', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { if (j && j.ok) { setTun(j); setDirInput(j.chatExportDir || '') } })
          .catch(() => { /* 面板 API 没起来就静默，不影响主功能 */ })
      }
      const loadImportant = () => {
        fetch(API + '/important', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { if (j && j.ok) setImp(j) })
          .catch(() => { /* 同上，静默 */ })
      }
      const saveTun = (patch, onDone) => {
        fetch(API + '/tunables', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then(r => r.json())
          .then(j => {
            if (j && j.ok) {
              setTun(t => ({ ...(t || {}), ...j }))
              const msg = j.movedChatFiles ? `已移动 ${j.movedChatFiles} 个对话文件到新位置` : '已保存，下次检索生效'
              if (onDone) onDone(msg)
              else setTunMsg(msg)
            } else {
              const msg = '保存失败：' + ((j && j.error) || '未知错误')
              if (onDone) onDone(msg)
              else setTunMsg(msg)
            }
          })
          .catch(e => {
            const msg = '保存失败：' + e.message
            if (onDone) onDone(msg)
            else setTunMsg(msg)
          })
      }
      useEffect(() => { load(); loadTun(); loadImportant(); loadQwen() }, [])
      useEffect(() => { if (tab === 'chats') loadChats() }, [tab])

      const loadQwen = () => {
        fetch(API + '/qwen', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { if (j && j.ok) setQwen(j) })
          .catch(() => { /* 静默 */ })
      }
      const saveQwen = (patch) => {
        fetch(API + '/qwen', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then(r => r.json())
          .then(j => {
            if (j && j.ok) { setQwen(j); setKeyInput(''); setQwenMsg('已保存，下次检索生效') }
            else setQwenMsg('保存失败：' + ((j && j.error) || '未知错误'))
          })
          .catch(e => setQwenMsg('保存失败：' + e.message))
      }

      const doSearch = () => {
        const query = q.trim()
        if (!query) { setResults([]); return }
        setSearching(true)
        fetch(API + '/search?q=' + encodeURIComponent(query), { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { setResults(j.results || []); setSearching(false) })
          .catch(e => { setErr('搜索失败：' + e.message); setSearching(false) })
      }

      const openDiary = () => {
        fetch(API + '/open-diary', { cache: 'no-store' })
          .then(r => r.json())
          .then(j => { if (!j.ok) alert('打不开：' + (j.error || '未知错误')) })
          .catch(e => alert('打不开：' + e.message))
      }

      if (err) return h('div', { className: 'mk-root' }, h('div', { className: 'mk-wrap' }, h('div', { className: 'mk-card' }, err)))
      if (!data) return h('div', { className: 'mk-root' }, h('div', { className: 'mk-wrap mk-muted' }, '加载中…'))

      const TABS = [
        { id: 'overview', label: '概览' },
        { id: 'important', label: '重要的事' },
        { id: 'chats', label: '对话记录' },
      ]
      const stats = [
        ['认识', data.daysKnown != null ? String(data.daysKnown) : '—', '天', data.firstSeen ? `初次 ${data.firstSeen}` : ''],
        ['日记', String(data.diaryTotal ?? '—'), '篇', ''],
        ['记忆', String(data.memoryKb ?? '—'), 'KB', ''],
        ['重要记忆', String(data.relations ?? '—'), '条', ''],
      ]
      const listRows = (items, kind) => {
        if (!items || items.length === 0) return [h('div', { className: 'mk-none', key: 'none' }, kind === 'forget' ? '没有候选，干净。' : '还没有记录。')]
        return items.map((x, i) => h('div', { className: 'mk-item', key: i },
          h('div', { className: 'mk-meta' },
            h('span', { className: 'mk-badge' }, kind === 'mention' ? ((x.count || 0) > 0 ? `提过 ${x.count} 次` : '最近想起') : `${x.now || x.date || ''}`),
            kind === 'mention' && x.score != null ? h('span', { className: 'mk-badge' }, `分数 ${x.score}`) : null,
            h('span', null, (x.file || '').split(/[\\\\/]/).pop() || ''),
            x.last ? h('span', null, fmtTime(x.last)) : null,
          ),
          h('div', null, x.text || x.line || ''),
        ))
      }
      // 重要的事：整页列出关系片段（按重要度降序），内容搜索（纯前端过滤）
      // 单用户定位：不按署名筛选；〔署名〕只作为条目 badge 展示（有就显示，没有不显示）
      const impAll = (imp && imp.items) || []
      const whoTone = (name) => {
        let hsh = 0
        for (let i = 0; i < name.length; i++) hsh = (hsh * 31 + name.charCodeAt(i)) >>> 0
        return 'who-' + (hsh % 4)
      }
      const impItems = impAll.filter((x) =>
        (!impQ.trim() || String(x.text || '').includes(impQ.trim())))
      const impPage = h('div', { className: 'mk-card' },
        h('h3', null, `重要的事${imp ? `（${impItems.length}${impItems.length === impAll.length ? '' : ' / ' + impAll.length} 条）` : ''}`),
        h('div', { className: 'mk-chips' },
          h('input', {
            className: 'mk-input',
            style: { width: 170, padding: '5px 10px', fontSize: 12 },
            placeholder: '搜内容…',
            value: impQ,
            onChange: (e) => setImpQ(e.target.value),
          }),
        ),
        h('div', { className: 'mk-muted', style: { marginBottom: 12, fontSize: 12 } },
          '按〔重要度〕排序；永不降权。要细节时，用条目上的日期调 chat_search 翻那天的原话。'),
        imp
          ? (impItems.length
            ? impItems.map((x, i) => h('div', { className: 'mk-item' + (x.weight >= 90 ? ' mk-w100' : ''), key: i },
                h('div', { className: 'mk-meta' },
                  h('span', { className: 'mk-badge' }, x.date),
                  h('span', { className: 'mk-badge' }, `重要度 ${x.weight}`),
                  x.who ? h('span', { className: 'mk-badge ' + whoTone(x.who) }, x.who) : (x.age != null ? h('span', null, x.age === 0 ? '今天' : `${x.age} 天前`) : null),
                ),
                h('div', { style: { lineHeight: 1.75 } }, x.text),
              ))
            : h('div', { className: 'mk-none' }, impQ ? '没有匹配的条目。' : '还没有关系片段。'))
          : h('div', { className: 'mk-muted' }, '加载中…'),
      )

      const chatsTab = () => {
    const c = chats
    if (!c) return h('div', { className: 'mk-card' }, h('div', { className: 'mk-muted' }, '加载中…'))
    const mode = c.exportMode || ''
    const pick = (workspace) => {
      const sel = (c.exportWorkspaces || []).slice()
      const i = sel.indexOf(workspace)
      if (i >= 0) sel.splice(i, 1)
      else sel.push(workspace)
      setChats({ ...c, exportWorkspaces: sel, exportMode: 'selected' })
      saveChatsTun({ exportMode: 'selected', exportWorkspaces: sel })
    }
    return h(React.Fragment, null,
      h('div', { className: 'mk-card' },
        h('h3', null, '保存位置与迁移'),
        h('div', { className: 'mk-muted', style: { marginBottom: 10, fontSize: 12 } },
          '每天自动导出对话到这里的 <工作区名>/YYYY-MM/ 下（各工作区分目录，不混一个文件）。默认在记忆库目录下的「对话记录/」。更改位置时旧数据整个移动过去、不留副本。'),
        h('div', { style: { display: 'flex', gap: 8 } },
          h('input', {
            style: { flex: 1, minWidth: 0, background: 'var(--dsw-alias-bg-layer-2, #f5f5f5)', color: 'var(--dsw-alias-label-tertiary, #999)', cursor: 'default' },
            readOnly: true,
            value: c.chatDir || '',
            title: '点「更改」选择新位置',
          }),
          h('button', { className: 'mk-btn', onClick: async () => {
            try {
              const r = await fetch(API + '/pick-dir', { method: 'POST' })
              const j = await r.json()
              if (j && j.ok && j.path) { setDirInput(j.path); saveTun({ chatExportDir: j.path }, (m) => { setDirMsg(m); loadChats() }) }
              else if (j && j.ok) setDirMsg('没选目录（已取消）')
              else setDirMsg('选择失败：' + ((j && j.error) || '未知'))
            } catch (e) { setDirMsg('选择失败：' + e.message) }
          } }, '更改'),
          h('button', { className: 'mk-btn', onClick: () => saveTun({ chatExportDir: '' }, (m) => { setDirMsg(m); loadChats() }) }, '恢复默认'),
          h('button', { className: 'mk-btn', onClick: async () => {
            try {
              const r = await fetch(API + '/open-dir', { method: 'POST' })
              const j = await r.json()
              if (j && j.ok) setDirMsg('已打开：' + j.path)
              else setDirMsg('打开失败：' + ((j && j.error) || '未知'))
            } catch (e) { setDirMsg('打开失败：' + e.message) }
          } }, '打开目录'),
        ),
        h('div', { style: { marginTop: 8 } },
          h('button', { className: 'mk-btn', onClick: async () => {
            try {
              const r = await fetch(API + '/export-yesterday', { method: 'POST' })
              const j = await r.json()
              if (j && j.ok && j.result && j.result.ok === false) setDirMsg('导出失败：' + (j.result.reason || '未知'))
              else if (j && j.ok) { const n = j.result && j.result.paths ? j.result.paths.length : 0; setDirMsg(n ? `已导出 ${n} 个文件` : '昨天没有需要导出的'); loadChats() }
              else setDirMsg('导出失败：' + ((j && j.error) || '未知'))
            } catch (e) { setDirMsg('导出失败：' + e.message) }
          } }, '立即导出昨天'),
        ),
        dirMsg ? h('div', { className: 'mk-muted', style: { marginTop: 6, fontSize: 12 } }, dirMsg) : null,
      ),
      h('div', { className: 'mk-card' },
        h('h3', null, '工作区识别与导出筛选'),
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
          h('input', { type: 'checkbox', checked: !!c.autoExportChat, disabled: chatsBusy, onChange: (e) => { const v = e.target.checked; setChats({ ...c, autoExportChat: v }); saveChatsTun({ autoExportChat: v }) } }),
          h('span', null, '每日自动导出对话（当天第一次构建时补昨天）'),
        ),
        h('div', { style: { display: 'flex', gap: 14, marginBottom: 10, fontSize: 12, flexWrap: 'wrap' } },
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } }, h('input', { type: 'radio', name: 'em', checked: mode === 'all', onChange: () => { setChats({ ...c, exportMode: 'all' }); saveChatsTun({ exportMode: 'all' }) } }), '导出全部工作区'),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } }, h('input', { type: 'radio', name: 'em', checked: mode === 'selected', onChange: () => { setChats({ ...c, exportMode: 'selected' }); saveChatsTun({ exportMode: 'selected' }) } }), '仅导出勾选的工作区'),
          h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } }, h('input', { type: 'radio', name: 'em', checked: mode !== 'all' && mode !== 'selected', onChange: () => { setChats({ ...c, exportMode: '' }); saveChatsTun({ exportMode: '' }) } }), '默认（personas 优先）'),
        ),
        (c.workspaces || []).length ? c.workspaces.map((w) => h('div', { key: w.cwd, style: { display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', fontSize: 12 } },
          h('input', { type: 'checkbox', checked: (c.exportWorkspaces || []).includes(w.cwd), disabled: chatsBusy, onChange: () => pick(w.cwd) }),
          h('span', { style: { fontFamily: 'monospace', fontSize: 11 } }, w.cwd),
          w.personaId ? h('span', { className: 'mk-badge' }, '🐟 ' + w.personaId) : null,
          h('span', { className: 'mk-muted' }, '· ' + w.sessions + ' 个会话 · ' + w.slug + '/'),
        )) : h('div', { className: 'mk-none' }, '没扫到会话工作区'),
        h('div', { style: { marginTop: 8, display: 'flex', gap: 8 } },
          h('button', { className: 'mk-btn', onClick: loadChats }, '↻ 重新扫描'),
          h('span', { className: 'mk-muted', style: { fontSize: 11, alignSelf: 'center' } }, '勾选只改「仅导出勾选」模式下的名单'),
        ),
      ),
      h('div', { className: 'mk-card' },
        h('h3', null, '最近导出归档'),
        h('div', { className: 'mk-muted', style: { marginBottom: 8, fontSize: 12 } }, '已落盘的文件（最近 15 个）'),
        (c.recent || []).length ? c.recent.map((r, i) => h('div', { key: i, style: { display: 'flex', gap: 8, padding: '3px 0', fontSize: 12 } },
          h('span', { className: 'mk-badge' }, r.ws),
          h('span', null, r.date),
          h('span', { className: 'mk-muted' }, r.kb + ' KB'),
        )) : h('div', { className: 'mk-none' }, '还没有导出文件'),
      ),
    )
  }

  return h('div', { className: 'mk-root' },
        h('div', { className: 'mk-wrap' },
          h('div', { className: 'mk-hero' },
            h('div', { style: { fontSize: 26 } }, '🐟'),
            h('div', null,
              h('div', { style: { fontWeight: 650, fontSize: 16 } }, '记忆', data.version
              ? h('span', { style: { marginLeft: 8, fontSize: 11, fontWeight: 400, color: 'var(--dsw-alias-label-secondary, #888)' } }, `v${data.version}`)
              : null),
              h('div', { className: 'mk-muted' }, '长期记忆守门员：状态、检索、遗忘候选、回忆强化'),
            ),
            h('div', { style: { marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center' } },
              at ? h('span', { className: 'mk-muted' }, `更新于 ${new Date(at).toLocaleTimeString('zh-CN', { hour12: false })}`) : null,
              h('button', { className: 'mk-btn', onClick: load, title: '重新读一次记忆状态' }, '↻ 刷新'),
              h('button', { className: 'mk-btn', onClick: openDiary, title: '打开日记目录' }, '📂 日记目录'),
            ),
          ),
          h('div', { className: 'mk-tabs', role: 'tablist' },
            ...TABS.map((t) => h('button', {
              key: t.id, type: 'button', role: 'tab',
              className: 'mk-tab' + (tab === t.id ? ' on' : ''),
              onClick: () => setTab(t.id),
            }, t.label)),
          ),
          tab === 'important' ? impPage : null,
          tab === 'chats' ? chatsTab() : null,
          tab === 'overview' ? h(React.Fragment, null,
          data && data.workspaceMissing ? h('div', {
            className: 'mk-card',
            style: { borderLeft: '3px solid #e5484d', background: 'rgba(229,72,77,0.08)', marginBottom: 12 },
          },
            h('div', { style: { fontSize: 12, color: '#e5484d', fontWeight: 600, marginBottom: 4 } }, '⚠ 工作区配置可能失效'),
            h('div', { className: 'mk-muted', style: { fontSize: 12 } },
              '插件配置里的 workspace 目录不存在（改过名或删了？）。请改插件配置的 workspace / personas[].workspace 后重启，否则日记、检索、对话导出都会静默转空。'),
          ) : null,
          h('div', { className: 'mk-stats' },
            ...stats.map(([k, n, u, sub], i) => h('div', { className: 'mk-stat', key: i },
              h('div', null, h('span', { className: 'n' }, n), h('span', { className: 'u' }, u)),
              h('div', { className: 'k' }, k),
              sub ? h('div', { className: 'u', style: { marginTop: 2, marginLeft: 0 } }, sub) : null,
            )),
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, '返回层（省 token）'),
            h('div', { className: 'mk-muted', style: { marginBottom: 12, fontSize: 12 } },
              '只影响「给模型看多少」，不动检索与打分；拖完即存，下次检索就按新值。'),
            h('div', { style: { display: 'flex', justifyContent: 'space-between' } },
              h('span', { className: 'mk-k' }, '上下文行数'),
              h('span', { className: 'mk-v' }, `${tun ? tun.effective.contextLines : '—'} 行（0 = 不附，最省）`)),
            h('input', {
              type: 'range', min: 0, max: 3, step: 1, style: { width: '100%' },
              value: tun ? tun.effective.contextLines : 0,
              disabled: !tun,
              onChange: (e) => setTun(t => ({ ...t, effective: { ...t.effective, contextLines: Number(e.target.value) } })),
              onMouseUp: (e) => saveTun({ contextLines: Number(e.target.value) }),
              onTouchEnd: (e) => saveTun({ contextLines: Number(e.target.value) }),
            }),
            h('div', { style: { display: 'flex', justifyContent: 'space-between', marginTop: 12 } },
              h('span', { className: 'mk-k' }, '每条字数上限'),
              h('span', { className: 'mk-v' }, `${tun ? tun.effective.resultChars : '—'} 字`)),
            h('input', {
              type: 'range', min: 80, max: 1000, step: 20, style: { width: '100%' },
              value: tun ? tun.effective.resultChars : 400,
              disabled: !tun,
              onChange: (e) => setTun(t => ({ ...t, effective: { ...t.effective, resultChars: Number(e.target.value) } })),
              onMouseUp: (e) => saveTun({ resultChars: Number(e.target.value) }),
              onTouchEnd: (e) => saveTun({ resultChars: Number(e.target.value) }),
            }),
            h('div', { className: 'mk-muted', style: { marginTop: 10, fontSize: 12 } },
              '默认 1 行 / 400 字：一次检索约多 1.3K tokens（≈¥0.003）。嫌贵把上下文调 0，正文补全仍保留。'),
            tunMsg ? h('div', { className: 'mk-muted', style: { marginTop: 6, fontSize: 12 } }, tunMsg) : null,
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, 'Qwen 加速（可选）'),
            h('div', { style: { marginBottom: 10, fontSize: 12, color: '#c0392b', fontWeight: 600 } },
              '⚠️ key 只存本机文件：禁止复制、发送、上传给任何人。'),
            h('div', { className: 'mk-muted', style: { marginBottom: 10, fontSize: 12 } },
              '配了百炼 key 后，检索改成 Qwen embedding + rerank 优先；任何一步失败自动回退本地。输入框保存后会自动清空，页面上只显示掩码。'),
            h('div', { className: 'mk-muted', style: { marginBottom: 10, fontSize: 12 } },
              '向量维度默认 1024——实测 1024 和 2560 命中率持平，调大只会多占存储，不用改。'),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
              h('input', {
                type: 'checkbox', checked: !!(qwen && qwen.enabled), disabled: !qwen,
                onChange: (e) => saveQwen({ qwenEnabled: e.target.checked }),
              }),
              h('span', null, qwen && qwen.enabled ? '已启用' : '已关闭（走本地 bge-small）'),
            ),
            h('div', { className: 'mk-muted', style: { fontSize: 12, marginBottom: 6 } },
              qwen && qwen.hasKey ? ('已保存 key：' + qwen.keyMasked) : '还没有填 key（未配置时不会调用 Qwen）'),
            h('div', { style: { display: 'flex', gap: 8 } },
              h('input', {
                className: 'mk-input', type: 'password', placeholder: 'sk-...（留空不覆盖）',
                value: keyInput, onChange: (e) => setKeyInput(e.target.value), style: { flex: 1 },
              }),
              h('button', { className: 'mk-btn', disabled: !keyInput.trim(), onClick: () => saveQwen({ qwenApiKey: keyInput.trim() }) }, '保存 key'),
              qwen && qwen.hasKey
                ? h('button', {
                  className: 'mk-btn',
                  style: { color: '#c0392b' },
                  onClick: () => { if (window.confirm('删除本地 key 文件？删除后 Qwen 自动关闭，改走本地。')) saveQwen({ action: 'delete' }) },
                }, '删除 key')
                : null,
            ),
            h('div', { style: { display: 'flex', gap: 16, marginTop: 10, fontSize: 13 } },
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                h('input', { type: 'checkbox', checked: !!(qwen && qwen.embedding), disabled: !qwen, onChange: (e) => saveQwen({ qwenEmbedding: e.target.checked }) }),
                ' 用 Qwen 做向量'),
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
                h('input', { type: 'checkbox', checked: !!(qwen && qwen.rerank), disabled: !qwen, onChange: (e) => saveQwen({ qwenRerank: e.target.checked }) }),
                ' 用 Qwen 重排'),
            ),
            qwenMsg ? h('div', { className: 'mk-muted', style: { marginTop: 8, fontSize: 12 } }, qwenMsg) : null,
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, '搜索记忆'),
            h('input', {
              className: 'mk-input',
              placeholder: '输入关键词，回车搜索（比如：搬家、旅行、生日）',
              value: q,
              onChange: (e) => setQ(e.target.value),
              onKeyDown: (e) => { if (e.key === 'Enter') doSearch() },
            }),
            searching ? h('div', { className: 'mk-none' }, '搜索中…') : null,
            results === null ? null
              : results.length === 0 ? h('div', { className: 'mk-none' }, `没找到「${q}」——换个说法试试`)
                : h('div', { style: { marginTop: 8 } }, ...listRows(results.map(r => ({ ...r, now: `得分 ${r.score}` })), 'search')),
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, '记忆分层与遗忘'),
            h('div', { className: 'mk-muted', style: { marginBottom: 10, fontSize: 12 } },
              '重要记忆不自动淘汰；日记默认只检索最近 6 个月，更老的算忘了、按日期还能翻。'),
            h('div', { className: 'mk-row' },
              h('span', { className: 'mk-k' }, '人格骨架（自我）'),
              h('span', { className: 'mk-v' }, '每次必读')),
            h('div', { className: 'mk-row' },
              h('span', { className: 'mk-k' }, '重要记忆'),
              h('span', { className: 'mk-v' }, `${data.relations} 条 · 永不降权`)),
            h('div', { className: 'mk-row' },
              h('span', { className: 'mk-k' }, '日记'),
              h('span', { className: 'mk-v' }, '最近 6 个月进检索')),
            h('div', { className: 'mk-meta', style: { marginTop: 8, marginBottom: 4 } },
              h('span', { className: (data.hard || []).length ? 'mk-warn' : 'mk-ok' }, `降权候选（${(data.hard || []).length} 硬 / ${(data.soft || []).length} 软）`)),
            ...listRows((data.hard || []).length ? data.hard : data.soft, 'forget'),
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, '最近想起'),
            h('div', { className: 'mk-muted', style: { marginBottom: 8, fontSize: 12 } },
              '检索命中过的记忆（自动记录）；手动加固过的会显示「提过 N 次」。'),
            ...listRows(data.mentionsTop, 'mention'),
          ),
          h('div', { className: 'mk-card' },
            h('h3', null, '我自己想的'),
            (data.notes || []).length === 0 ? h('div', { className: 'mk-none' }, '（空）')
              : (data.notes || []).map((n, i) => h('div', { className: 'mk-item', key: i }, n)),
          ),
          ) : null,
        ),
      )
    }

    function apply(ctx) {
      const slots = ctx.get('slots')
      if (slots === undefined) return
      slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, MkPage))
      slots.inject('sidebar.panellist', () => slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 21, label: () => '记忆' }, MkIcon))
    }

    exports.apply = apply
    exports.inject = inject
    exports.MkPage = MkPage
    return module.exports
  },
})
