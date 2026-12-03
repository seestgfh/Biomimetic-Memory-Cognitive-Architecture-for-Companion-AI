#!/usr/bin/env python3
"""
Convert WeChat export messages.txt → weakly-labeled memory selection JSONL.

Privacy:
- Strip wxids / avatars / media paths
- Replace real display names with PeerA / PeerB
- Redact phones / long digits / emails
- Output ONLY desensitized JSONL (never copy raw into training file)

Label policy (银标准，陪伴选取器):
- skip: 寒暄、表情、极短无信息、纯媒体占位
- remember: 自我披露 / 偏好雷点 / 边界 / 称呼 / 约定计划 / 关系里程碑 / 明确记住
- stage: durable vs tentative
"""

from __future__ import annotations

import argparse
import json
import random
import re
from collections import Counter
from pathlib import Path

MSG_RE = re.compile(
    r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] (.+?)\(([^)]+)\)(?: \[.*?\])?: (.*)$"
)
SYS_RE = re.compile(r"^\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\] \[系统\] (.*)$")

PHONE_RE = re.compile(r"1[3-9]\d{9}")
EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
LONG_DIGIT_RE = re.compile(r"\d{7,}")
MEDIA_RE = re.compile(r"\[(图片|表情|语音|视频|文件|位置|链接|红包|转账|引用).*?\]|media/[\w./-]+", re.I)
EMOJI_ONLY_RE = re.compile(r"^(?:\[表情\]|\[笑脸\]|\[呲牙\]|\[捂脸\]|😂|🤣|😊|😭|🥺|❤️|💕|😅|🤔)+$")

SKIP_RE = re.compile(
    r"^(?:你好|嗨|哈喽|在吗|在不在|早上好|晚安|嗯+|哦+|噢+|啊+|好的|ok|okay|哈哈哈*|嘿嘿*|呵呵*|呜呜*|哎+|额+|嗯嗯|拜拜|再见|？|\?|。|好|行|啊这|确实|没事|好吧|嗯嗯嗯)+$",
    re.I,
)

NICK_RE = re.compile(r"(?:叫我|喊我|称呼我|别叫我|不要叫)\s*([^\s，。！？,.!]{1,12})")
PREF_RE = re.compile(r"(?:我)?(?:喜欢|爱|讨厌|害怕|不想|不要|受不了|介意)[^。！？\n]{0,40}")
BOUNDARY_RE = re.compile(r"(?:不要|别|别再|别跟我|边界|隐私|别提|别说|删掉|互删|分手|就到这)")
PLAN_RE = re.compile(r"(?:明天|后天|周末|一起|约|见面|出来|高铁|火车|飞机|几点)")
REMEMBER_RE = re.compile(r"(?:记住|别忘|记得住|记一下|记着)")
MILESTONE_RE = re.compile(
    r"(?:第一次|喜欢你|爱上|表白|在一起|分手|互删|再见了|拜拜了|事已至此|遗憾|放下|当朋友|告白|表白)"
)
FEELING_RE = re.compile(r"(?:难过|开心|焦虑|崩溃|想你|失眠|心疼|委屈|生气|失望|感动|安心|害怕)")
HABIT_RE = re.compile(r"(?:总是|每次|一般会|习惯|口头禅|每天)")
IDENTITY_RE = re.compile(r"(?:我是|我在|我读|我学|我工作|过敏|星座|MBTI|家乡)")

NAME_MAP_DEFAULT = {
    "Rin_0cean": "PeerA",
    "Jasmonite": "PeerB",
    "xlk": "FriendX",
    "XLK": "FriendX",
}

# Optional third-party names observed in exports (extend per dataset)
EXTRA_REDACT = {
    "季珈名": "PersonX",
}


def redact(text: str, name_map: dict[str, str]) -> str:
    t = text
    for real, fake in sorted({**EXTRA_REDACT, **name_map}.items(), key=lambda x: -len(x[0])):
        t = t.replace(real, fake)
    t = PHONE_RE.sub("[PHONE]", t)
    t = EMAIL_RE.sub("[EMAIL]", t)
    t = LONG_DIGIT_RE.sub("[NUM]", t)
    t = MEDIA_RE.sub("[MEDIA]", t)
    t = re.sub(r"wxid_[\w]+", "[WXID]", t)
    t = re.sub(r"\s+", " ", t).strip()
    return t


def is_media_placeholder(text: str) -> bool:
    t = text.strip()
    if not t:
        return True
    if t.startswith("[") and ("图片" in t or "表情" in t or "语音" in t or "视频" in t or "MEDIA" in t):
        return True
    if "media/" in t:
        return True
    if EMOJI_ONLY_RE.match(t):
        return True
    return False


def weak_label(text: str) -> dict:
    raw = text.strip()
    if len(raw) < 2 or is_media_placeholder(raw) or SKIP_RE.match(raw):
        return {"action": "skip", "stage": None, "category": None, "salience": 0.05, "reason": "mundane"}

    # short low-info
    if len(raw) <= 4 and not REMEMBER_RE.search(raw) and not NICK_RE.search(raw):
        return {"action": "skip", "stage": None, "category": None, "salience": 0.08, "reason": "too_short"}

    remember_flag = bool(REMEMBER_RE.search(raw))
    category = "other"
    stage = "tentative"
    salience = 0.45
    reason = "self_disclosure"

    if NICK_RE.search(raw):
        category, stage, salience, reason = "nickname", "durable", 0.92, "nickname"
    elif BOUNDARY_RE.search(raw) and (len(raw) > 6 or "删" in raw or "分手" in raw):
        category, stage, salience, reason = "boundary", "durable", 0.9, "boundary"
    elif MILESTONE_RE.search(raw):
        category, stage, salience, reason = "milestone", "durable", 0.88, "milestone"
    elif PREF_RE.search(raw):
        boundaryish = bool(re.search(r"讨厌|不要|害怕|受不了|介意", raw))
        category = "boundary" if boundaryish else "preference"
        stage, salience, reason = "durable", 0.82 if boundaryish else 0.72, "preference"
    elif remember_flag:
        category, stage, salience, reason = "fact", "durable", 0.95, "explicit_remember"
    elif PLAN_RE.search(raw) and len(raw) >= 8:
        category, stage, salience, reason = "plan", "tentative", 0.55, "plan"
    elif HABIT_RE.search(raw):
        category, stage, salience, reason = "habit", "durable", 0.7, "habit"
    elif IDENTITY_RE.search(raw) and len(raw) >= 6:
        category, stage, salience, reason = "fact", "durable", 0.75, "identity"
    elif FEELING_RE.search(raw) and len(raw) >= 6:
        category, stage, salience, reason = "feeling", "tentative", 0.5, "feeling"
    elif len(raw) >= 18 and re.search(r"(我|你)", raw):
        # weak episodic self-talk — keep tentative, many will be noise
        category, stage, salience, reason = "feeling", "tentative", 0.42, "long_self"
    else:
        return {"action": "skip", "stage": None, "category": None, "salience": 0.15, "reason": "no_signal"}

    gist = raw[:48]
    return {
        "action": "remember",
        "stage": stage,
        "category": category,
        "salience": salience,
        "rememberFlag": remember_flag,
        "content": raw[:240],
        "gist": gist,
        "reason": reason,
    }


def parse_messages(path: Path, name_map: dict[str, str]):
    messages = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        m = MSG_RE.match(line)
        if not m:
            continue
        ts, display, wxid, content = m.groups()
        speaker = name_map.get(display, "PeerX")
        # learn unknown display names
        if display not in name_map and not display.startswith("["):
            # keep map stable: first unknown -> already PeerX
            pass
        text = redact(content, name_map)
        if not text or text == "[MEDIA]":
            continue
        messages.append({"ts": ts, "speaker": speaker, "text": text})
    return messages


def build_samples(messages, context_k: int = 2, max_skip_keep_ratio: float = 2.5, seed: int = 42):
    rng = random.Random(seed)
    remembers = []
    skips = []
    for i, msg in enumerate(messages):
        label = weak_label(msg["text"])
        ctx = messages[max(0, i - context_k) : i]
        sample = {
            "id": f"wx_{i:06d}",
            "source": "wechat_situationship_desensitized",
            "timestamp": msg["ts"],
            "speaker": msg["speaker"],
            "context": [{"speaker": c["speaker"], "text": c["text"]} for c in ctx],
            "user": msg["text"],
            "label": {
                "action": label["action"],
                "stage": label.get("stage"),
                "category": label.get("category"),
                "salience": label.get("salience"),
                "rememberFlag": label.get("rememberFlag", False),
                "content": label.get("content"),
                "gist": label.get("gist"),
                "reason": label.get("reason"),
                "weak": True,
            },
            "gold_question": "三个月后若仍是亲密关系，是否还值得记得这句？",
            "meta": {
                "relationship": "situationship_ended_mutual_delete",
                "note": "银标准弱标注，结束关系片段对 boundary/milestone 有参考价值；需人工抽检",
            },
        }
        if label["action"] == "remember":
            remembers.append(sample)
        else:
            skips.append(sample)

    # downsample skips so remember:skip ≈ 1 : max_skip_keep_ratio
    target_skips = min(len(skips), int(len(remembers) * max_skip_keep_ratio))
    skips = rng.sample(skips, target_skips) if target_skips < len(skips) else skips
    out = remembers + skips
    rng.shuffle(out)
    return out, len(remembers), len(skips)


def split_train_val(samples, val_ratio=0.1, seed=42):
    rng = random.Random(seed)
    idx = list(range(len(samples)))
    rng.shuffle(idx)
    n_val = max(1, int(len(samples) * val_ratio))
    val_i = set(idx[:n_val])
    train, val = [], []
    for i, s in enumerate(samples):
        (val if i in val_i else train).append(s)
    return train, val


def write_jsonl(path: Path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8") as f:
        for r in rows:
            f.write(json.dumps(r, ensure_ascii=False) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, required=True)
    ap.add_argument("--peer-a", default="Rin_0cean")
    ap.add_argument("--peer-b", default="Jasmonite")
    args = ap.parse_args()

    name_map = {args.peer_a: "PeerA", args.peer_b: "PeerB"}
    messages = parse_messages(args.input, name_map)
    samples, n_rem, n_skip = build_samples(messages)
    train, val = split_train_val(samples)

    args.out_dir.mkdir(parents=True, exist_ok=True)
    write_jsonl(args.out_dir / "selection_train.jsonl", train)
    write_jsonl(args.out_dir / "selection_val.jsonl", val)

    cat = Counter(s["label"]["category"] for s in samples if s["label"]["action"] == "remember")
    stage = Counter(s["label"]["stage"] for s in samples if s["label"]["action"] == "remember")
    reason = Counter(s["label"]["reason"] for s in samples)

    report = {
        "parsed_messages": len(messages),
        "samples_total": len(samples),
        "remember": n_rem,
        "skip_kept": n_skip,
        "train": len(train),
        "val": len(val),
        "categories": dict(cat),
        "stages": dict(stage),
        "reasons_top": reason.most_common(20),
        "privacy": "names→PeerA/PeerB; phones/emails/wxid redacted; raw chat must not be committed",
        "label_type": "weak_silver",
        "next": "人工抽检 val；尤其核对 boundary/milestone/preference 误标",
    }
    (args.out_dir / "report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
