const fs = require('fs')
const p = 'C:/Users/flywalker/.dsh/plugins/dsh-memory-keeper/README.md'
let lines = fs.readFileSync(p, 'utf8').split('\n')
const out = []
let i = 0
let replaced = false
while (i < lines.length) {
  const l = lines[i]
  if (!replaced && l.startsWith('- **v0.8.9 日常提质')) {
    out.push('- **早期版本概览**：v0.8.x 检索增强与对话解耦（改口成对标示 / carry / IDF 覆盖加权 / 日期旁注 / 对话自动导出）；v0.7 SLOTS 槽位；v0.6 日常轻量化（今日快照 / 短句拼上轮 / 时间衰减默认关 / Qwen 默认关）——详见 git 历史。')
    replaced = true
    i += 1
    while (i < lines.length && !lines[i].startsWith('- **Qwen 默认关闭**（v0.6.3')) i += 1
    i += 1
    continue
  }
  // 实验开关合并：entityGraphEnabled + nearbyExpand → 一行；mmrEnabled/capPerDay 删
  if (l.startsWith('| `entityGraphEnabled`')) {
    out.push('| `entityGraphEnabled` / `nearbyExpand` / `mmrEnabled` / `capPerDay` | 全关 | 实验性开关，默认全关（按需在配置里打开） |')
    i += 1
    while (i < lines.length && (lines[i].startsWith('| `nearbyExpand`') || lines[i].startsWith('| `mmrEnabled`') || lines[i].startsWith('| `capPerDay`'))) i += 1
    continue
  }
  // 删「试过但不用」整行
  if (l.startsWith('- **试过但不用的**')) { i += 1; continue }
  // 删「关掉 embeddingEnabled 实测」行
  if (l.startsWith('| ~~关掉 `embeddingEnabled` 的效果~~')) { i += 1; continue }
  out.push(l)
  i += 1
}
fs.writeFileSync(p, out.join('\n'), 'utf8')
console.log('done, lines:', out.length)
