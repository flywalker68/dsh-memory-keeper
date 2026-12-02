# bench22-adapter

Bench 2.2（大肥鱼记忆系统挑战赛）的 `System` 适配器。

## 文件

- `dsh_memory_keeper.py` — 适配器本体（`class MemoryKeeper(System)`，实现 `ingest` / `retrieve`）

## 放置方式（赛方侧）

1. 从本仓库的冻结 tag 干净检出
2. 把 `dsh_memory_keeper.py` 复制到 `harness/bench22/`（与 `systems.py` 同级）
3. 在 `harness/bench22/systems.py` 的 `REGISTRY` 里加一行（**注意：必须用延迟导入**，否则和 systems.py 形成循环导入）：
   ```python
   "dsh-memory-keeper": lambda gw: __import__(f"{__package__}.dsh_memory_keeper", fromlist=["MemoryKeeper"]).MemoryKeeper(gw),
   ```
   **不要**在 systems.py 顶部写 `from .dsh_memory_keeper import MemoryKeeper`（会循环导入）。
4. 跑：`python -m bench22.runner --release DIR --system dsh-memory-keeper --split dev --run R1`

## 输入格式（harness 提供的 turn）

```python
{'turn': 1, 'time': '2026-09-01T22:41:00+08:00', 'user': '...', 'assistant': '...'}
```

## 行为说明

- `ingest(turn)`：逐轮严格按顺序接收历史
- `retrieve(question, now, cutoff_turn)`：BM25（中文 bigram，K1=1.2/B=0.75）+ 本地子块切分 + 可选 Qwen embedding/rerank（走评测网关）+ 日期解析（约定类）
- 返回 `Retrieval(prompt, used_turns, meta)`：prompt = 最近 6 轮基础上下文 + 检索到的历史证据；used_turns 严格 ≤ cutoff
- **网关失败降级**：embedding 失败 → 纯 BM25；rerank 返回空 → 保持 RRF 顺序（不崩）
- **只读**：retrieve 不写任何记忆
- **无多模态**：图片/语音/文件按检索不到处理

## 本地验证（不跑官方试跑）

```python
from bench22.systems import REGISTRY
class MockGw:
    def embed(self, texts, phase, tag='', query=False):
        import numpy as np
        rng = np.random.default_rng(42)
        return [rng.normal(size=64).tolist() for _ in texts]
    def rerank(self, *a, **k):
        return None
s = REGISTRY['dsh-memory-keeper'](MockGw())
s.ingest({'turn': 1, 'time': '2026-09-01T22:41:00+08:00', 'user': '我四月十七生日', 'assistant': '阳历好记'})
r = s.retrieve('我生日是哪天', '2026-09-10', 1)
assert r.prompt and set(r.used_turns) <= {1}
```

## 边界

- 纯检索层，不做逐轮回放、增量提取、摘要、遗忘
- 不含任何 M01/M02 专用数据、专用提示词或写死人名
- 模型调用只走评测网关（`OPENAI_BASE_URL`），不自带密钥
- 成本：embedding 只对 ingest 的块做一次 + 每题 query embedding 一次；rerank 每题一次（可关）
