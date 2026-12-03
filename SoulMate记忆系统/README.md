# SoulMate 陪伴型记忆系统（打包）

仿生多存贮记忆：选择性编码 → STM/LTM → 遗忘曲线 → 线索检索 → 自然表达。  
本包为从 SoulMate 工程抽出的**记忆子系统**，便于备份、迁移或单独继续训练选取器。

## 目录结构

```
SoulMate记忆系统/
├── README.md                          ← 本说明
├── docs/
│   └── 架构说明.md
├── server/
│   ├── services/
│   │   ├── memoryArchitecture.ts      ← Companion Prompt / 编码器规则
│   │   └── memoryService.ts           ← 编码·巩固·遗忘·检索·纠正
│   ├── routes/
│   │   └── memory.ts                  ← HTTP API
│   ├── prisma/
│   │   └── MemoryTrace.prisma.snippet ← 数据模型片段
│   └── scripts/
│       └── wechat_to_selection_jsonl.py
├── mobile/
│   └── screens/
│       └── MemoryScreen.tsx           ← 记忆库 UI
└── data/
    └── memory_selection/              ← 脱敏训练/金标数据
        ├── selection_gold.jsonl       ← 人工金标（52 条可用）
        ├── selection_train.jsonl
        ├── selection_val.jsonl
        ├── human_review_priority.jsonl
        └── gold_report.json
```

## 核心能力

| 模块 | 作用 |
|------|------|
| Encode | 选择性记住（skip / tentative / durable） |
| Store | STM≈7 · LTM · 显著性 / 效价 / 唤醒 |
| Decay | Ebbinghaus `R = e^(-Δt/S)` |
| Retrieve | 中文线索 + 主题 + 情绪门控 + 联想激活 |
| Correct | 用户纠正立即覆盖 |
| Speak | 清晰 / 含糊表达提示（不背数据库） |

## 训练数据说明

- 来源：situationship 微信导出（已脱敏 PeerA/PeerB）
- **不含**原始 `messages.txt` / zip（隐私，未打包）
- 金标：`selection_gold.jsonl`（skip/remember；unsure 已排除）
- 弱标注一致率约 69%（见 `gold_report.json`）

## 接回 SoulMate 工程

把对应文件拷回：

- `server/src/services/` ← services
- `server/src/routes/` ← routes
- `mobile/src/screens/` ← screens
- `server/data/memory_selection/` ← data
- Prisma 片段合并进 `schema.prisma` 后执行 `npx prisma db push`

## 未包含（刻意）

- 原始微信聊天 / 媒体
- `.env`、数据库文件、node_modules
- 完整 SoulMate 前后端（仅记忆相关）
