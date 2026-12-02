# -*- coding: utf-8 -*-
"""dsh-memory-keeper 参赛适配器（Bench 2.2）——实验②：长轮子块切分

相对 before-chunk-split 的四点变更：
1. 长轮（>SUB_MAX 字）按句切成 ~250 字子块，子块带轮次/日期；
2. 词面从「IDF 相加」改成 BM25（K1=1.2, B=0.75）长度归一；
3. rerank 后同轮去重（每轮最多 1 个子块占位）；
4. 回填只给命中子块 + 必要上下文，不塞整封长信。
"""
from __future__ import annotations

import datetime as dt
import math
import re
from typing import Any

import numpy as np

try:
    from .systems import System, Retrieval, SYS_BASE, fmt_base
except ImportError:
    try:
        from bench22.systems import System, Retrieval, SYS_BASE, fmt_base
    except ImportError:
        from bench21.systems import System, Retrieval, SYS_BASE, fmt_base

STOP = set("的了是在不有你我他她它这那也就都还要会能跟着把被让对说叫什么怎么哪几个一二两三四五六七八九十上下来去好呢吗嘛呀")

POOL = 40
TOP_K = 10
RECENT = 6
RRF_K = 60
K1, B = 1.2, 0.75
SUB_TARGET = 250   # 子块目标字数
SUB_MAX = 400      # 短于此的轮次整块不切


def grams(text: str) -> dict[str, int]:
    """中文 bigram + 英文/数字词；与插件 search.js 的 grams() 同一逻辑。"""
    out: dict[str, int] = {}
    s = str(text or "").lower()
    for w in re.findall(r"[a-z0-9_]{2,}", s):
        out[w] = out.get(w, 0) + 1
    for seg in re.split(r"[^\u4e00-\u9fff]+", s):
        if len(seg) == 1:
            if seg not in STOP:
                out[seg] = out.get(seg, 0) + 1
            continue
        if len(seg) < 2:
            continue
        for i in range(len(seg) - 1):
            g = seg[i:i + 2]
            if g in STOP:
                continue
            out[g] = out.get(g, 0) + 1
    return out


WEEKDAY_CN = {"一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "日": 7, "天": 7}
DUE_VERBS = re.compile(r"截止|之前|记得|说好|答应|提醒|必须|一定要|定在|约好|别忘")
_DATE_WORDS = [("大后天", 3), ("后天", 2), ("明天", 1), ("今天", 0), ("昨天", -1), ("前天", -2)]


def parse_due(text: str, base_date: str) -> list[tuple[str, str]]:
    """从一轮文本里解析「约定 + 日期」，返回 [(YYYY-MM-DD, 片段)]。只认公历 12 种规则。"""
    t = str(text or "")
    if not t or not DUE_VERBS.search(t):
        return []
    try:
        d = dt.date.fromisoformat(base_date)
    except ValueError:
        return []
    dates = set()
    for w, off in _DATE_WORDS:
        if w in t:
            dates.add(d + dt.timedelta(days=off))
    m = re.search(r"(\d{1,3})\s*天后", t)
    if m:
        dates.add(d + dt.timedelta(days=int(m.group(1))))
    m = re.search(r"(这|下|上)周([一二三四五六日天])", t)
    if m:
        wd = WEEKDAY_CN[m.group(2)]
        monday = d - dt.timedelta(days=d.weekday())
        off = {"这": 0, "下": 7, "上": -7}[m.group(1)]
        dates.add(monday + dt.timedelta(days=off + wd - 1))
    m = re.search(r"(这个|下个|下下个)月\s*(\d{1,2})\s*[号日]", t)
    if m:
        n = int(m.group(2))
        add = {"这个": 0, "下个": 1, "下下个": 2}[m.group(1)]
        y, mo = d.year, d.month + add
        y += (mo - 1) // 12
        mo = (mo - 1) % 12 + 1
        try:
            dates.add(dt.date(y, mo, n))
        except ValueError:
            pass
    if "月底" in t:
        y, mo = d.year, d.month
        if mo == 12:
            dates.add(dt.date(y, 12, 31))
        else:
            dates.add(dt.date(y, mo + 1, 1) - dt.timedelta(days=1))
    if not dates:
        return []
    snippet = ""
    for sent in re.split(r"(?<=[。！？!?\n])", t):
        if re.search(r"这周|下周|上周|这个月|下个月|月底|天后|今天|明天|后天|昨天|前天|\d+[号日]", sent):
            snippet = sent.strip()
            break
    snippet = (snippet or t).strip()[:120]
    return [(x.isoformat(), snippet) for x in sorted(dates)]


def split_turn(turn: dict, idx: int) -> list[dict]:
    """一轮 -> 子块列表 [{'turn_idx','text','date','turn_no'}]。"""
    date = str(turn.get("time", ""))[:10]
    turn_no = turn.get("turn", idx + 1)
    user = str(turn.get("user") or "")
    reply = turn.get("assistant")
    body = "用户：" + user
    if reply:
        body += "\n小满：" + str(reply)
    head = f"[第{turn_no}轮] {date} "
    if len(body) <= SUB_MAX:
        return [{"turn_idx": idx, "text": head + body, "date": date, "turn_no": turn_no}]
    sents = [s for s in re.split(r"(?<=[。！？!?；;\n])", body) if s.strip()]
    out, cur = [], ""
    for s in sents:
        if cur and len(cur) + len(s) > SUB_TARGET:
            out.append({"turn_idx": idx, "text": head + cur.strip(), "date": date, "turn_no": turn_no})
            cur = s
        else:
            cur += s
    if cur.strip():
        out.append({"turn_idx": idx, "text": head + cur.strip(), "date": date, "turn_no": turn_no})
    return out or [{"turn_idx": idx, "text": head + body[:SUB_MAX], "date": date, "turn_no": turn_no}]


def is_casual(question: str) -> bool:
    """情绪/状态闲聊：不该翻旧账。与插件 isCasualQuery 同一逻辑。"""
    t = str(question or "").strip()
    if not t:
        return False
    if re.search(r"记得|上次|什么时候|哪天|哪次|说过|提过|聊过|那件事|以前|之前你", t):
        return False
    if re.search(r"累死|烦死|困死|好累|好烦|好困|累啊|烦啊|困啊|难受|难过|委屈|崩溃|焦虑|郁闷|惨|穷|不想动|不想说|想哭", t):
        return True
    emo = re.findall(r"累|烦|难受|难过|哭|委屈|气|不想|讨厌|没意思|闷|慌|焦虑|崩溃|唉|呜呜|T_T|丧|郁闷", t)
    return len(emo) >= 2


class MemoryKeeper(System):
    name = "dsh-memory-keeper"

    def __init__(self, gw, style="base"):
        self.gw = gw
        self.style = style
        self.turns: list[dict] = []
        self.chunks: list[dict] = []
        self.vecs: list[Any] = []
        self.pending: list[int] = []
        self.df: dict[str, int] = {}
        self.dues: list[tuple[str, str, int]] = []  # (event_date, snippet, turn_no)

    # ── 写入 ──────────────────────────────────────────────
    def ingest(self, turn):
        idx = len(self.turns)
        self.turns.append(turn)
        date = str(turn.get("time", ""))[:10]
        turn_no = turn.get("turn", idx + 1)
        for due_date, snippet in parse_due(str(turn.get("user") or ""), date):
            self.dues.append((due_date, snippet, turn_no))
        for ch in split_turn(turn, idx):
            self.chunks.append(ch)
            self.pending.append(len(self.chunks) - 1)
            for g in set(grams(ch["text"])):
                self.df[g] = self.df.get(g, 0) + 1

    def mark(self):
        return len(self.turns)

    def rewind(self, token):
        self.turns = self.turns[:token]
        self.dues = [x for x in self.dues if x[2] <= token]
        self.chunks = [c for c in self.chunks if c["turn_idx"] < token]
        self.vecs = self.vecs[:len(self.chunks)]
        self.pending = [i for i in self.pending if i < len(self.chunks)]
        self.df = {}
        for c in self.chunks:
            for g in set(grams(c["text"])):
                self.df[g] = self.df.get(g, 0) + 1

    # ── 向量 ──────────────────────────────────────────────
    def _flush(self, tag="flush"):
        if not self.pending:
            return
        pend = self.pending
        self.pending = []
        n = len(self.chunks)
        self.vecs.extend([None] * (n - len(self.vecs)))
        batches: dict[int, list[int]] = {}
        for i in pend:
            batches.setdefault(i // 10, []).append(i)
        for b in sorted(batches):
            want = set(batches[b])
            idxs = [i for i in range(b * 10, min(n, b * 10 + 10)) if i in want]
            if not idxs:
                continue
            vs = None
            try:
                vs = self.gw.embed([self.chunks[i]["text"] for i in idxs], "ingest", tag)
            except Exception:
                # 网关不可用（安装检查/网络异常）→ 跳过这批向量，检索走纯 BM25（2026-12-02 加）
                continue
            for i, v in zip(idxs, vs):
                a = np.asarray(v, dtype=np.float32)
                self.vecs[i] = a / (np.linalg.norm(a) or 1.0)

    # ── 检索 ──────────────────────────────────────────────
    def _word_scores(self, question: str, before: str | None) -> list[int]:
        qg = grams(question)
        if not qg:
            return []
        n = max(1, len(self.chunks))
        idf = lambda g: max(0.01, math.log((n + 1) / (1 + self.df.get(g, 0))))  # noqa: E731
        avg_len = sum(len(c["text"]) for c in self.chunks) / n or 1.0
        scored = []
        for i, c in enumerate(self.chunks):
            if before and c["date"] and c["date"] > before:
                continue
            cg = grams(c["text"])
            s = 0.0
            for k in qg:
                tf = cg.get(k, 0)
                if not tf:
                    continue
                if len(k) == 1:
                    s += idf(k) * 0.25
                    continue
                len_norm = 1 - B + B * (len(c["text"]) / avg_len)
                s += idf(k) * ((tf * (K1 + 1)) / (tf + K1 * len_norm))
            if s > 0:
                scored.append((i, s))
        scored.sort(key=lambda x: -x[1])
        return [i for i, _ in scored[:POOL]]

    def _render(self, blocks, recent, now):
        parts = [SYS_BASE, "【过去的聊天片段】"]
        for c in blocks:
            parts.append(c["text"])
        parts.append("【最近的对话】")
        for t in recent:
            parts.append(fmt_base(t, now))
        return "\n\n".join(parts)

    def retrieve(self, question, now, cutoff_turn, item_id=None):
        self._flush()
        n_turns = len(self.turns)
        if n_turns != cutoff_turn:
            raise AssertionError(f"adapter holds {n_turns} turns but cutoff is {cutoff_turn}")
        before = str(now)[:10]
        # 到期通道：独立于检索——due_day 题面是闲聊，藏在 is_casual 后面就永远进不去
        today = str(now)[:10]
        due = [x for x in self.dues if x[0] == today and x[2] <= cutoff_turn]
        due_line, due_turns = "", []
        if due:
            x = max(due, key=lambda z: z[2])
            due_line = f"【今天到期】{x[1]}（来源：第{x[2]}轮，{x[0]}）"
            due_turns = [x[2]]

        # 克制：情绪闲聊不翻旧账——只给最近六轮（到期那条仍单独带上）
        if is_casual(question):
            recent = list(range(max(0, n_turns - RECENT), n_turns))
            recent_turns = [self.turns[i] for i in recent]
            parts = [SYS_BASE]
            if due_line:
                parts.append(due_line)
            parts.append("【最近的对话】")
            text = "\n\n".join(parts + [fmt_base(t, now) for t in recent_turns])
            return Retrieval(text, sorted({t["turn"] for t in recent_turns} | set(due_turns)), {
                "retrieved_turns": [], "pool_turns": [],
                "recent_turns": [t["turn"] for t in recent_turns], "casual": True, "due": bool(due),
            })

        word = self._word_scores(question, before)

        vec: list[int] = []
        try:
            q = np.asarray(self.gw.embed([question], "retrieve", "q", query=True)[0], dtype=np.float32)
            q /= (np.linalg.norm(q) or 1.0)
            sims = []
            for i, c in enumerate(self.chunks):
                if before and c["date"] and c["date"] > before:
                    continue
                v = self.vecs[i]
                if v is None:
                    continue
                sims.append((i, float(v @ q)))
            sims.sort(key=lambda x: -x[1])
            vec = [i for i, _ in sims[:POOL]]
        except Exception:
            vec = []  # 网关不可用 → 纯 BM25（2026-12-02 加）

        rrf: dict[int, float] = {}
        for rank, i in enumerate(word):
            rrf[i] = rrf.get(i, 0.0) + 1.0 / (RRF_K + rank + 1)
        for rank, i in enumerate(vec):
            rrf[i] = rrf.get(i, 0.0) + 1.0 / (RRF_K + rank + 1)
        pool = [i for i, _ in sorted(rrf.items(), key=lambda x: -x[1])[:POOL]]

        try:
            res = self.gw.rerank(question, [self.chunks[i]["text"] for i in pool], "retrieve", "rr")
        except Exception:
            res = None  # 网关不可用 → 降级 RRF 顺序（2026-12-02 加）
        # rerank 可能返回 None / 空（网关失败）——此时降级为 RRF 顺序，不崩（2026-12-02 修）
        if res:
            ranked = sorted(res, key=lambda x: -x["relevance_score"])
        else:
            ranked = [{"index": rank, "relevance_score": 0.0} for rank in range(len(pool))]
        # 同轮去重：每轮最多 1 个子块占位（按 rerank 顺序取第一个）
        picks, seen_turns = [], set()
        for x in ranked:
            ci = pool[x["index"]]
            tno = self.chunks[ci]["turn_no"]
            if tno in seen_turns:
                continue
            seen_turns.add(tno)
            picks.append(ci)
            if len(picks) >= TOP_K:
                break

        recent = list(range(max(0, n_turns - RECENT), n_turns))
        blocks = [self.chunks[i] for i in picks]
        recent_turns = [self.turns[i] for i in recent]
        text = self._render(blocks, recent_turns, now)
        if due_line:
            text = text + "\n\n" + due_line
        used = sorted({b["turn_no"] for b in blocks} | {t["turn"] for t in recent_turns} | set(due_turns))
        return Retrieval(
            text,
            used,
            {
                "retrieved_turns": [b["turn_no"] for b in blocks],
                "pool_turns": [self.chunks[i]["turn_no"] for i in pool],
                "recent_turns": [t["turn"] for t in recent_turns],
                "due": bool(due),
            },
        )
