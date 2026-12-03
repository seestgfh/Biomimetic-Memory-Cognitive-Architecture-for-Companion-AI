# Memory selection training data

## Purpose
Train the companion **Encoder**：给定一句（+短上下文），判断 `skip | remember`，以及 `stage/category`。

## This export
- Source: situationship WeChat chat that later ended in mutual delete
- Used as **reference** for intimate/ambiguous-relationship disclosure patterns
- Labels are **weak/silver** (heuristic). Human spot-check before serious training.

## Files
| File | Notes |
|------|--------|
| `selection_train.jsonl` | desensitized weakly-labeled samples (gold ids patched) |
| `selection_val.jsonl` | holdout for spot-check + metrics |
| `selection_gold.jsonl` | human-decided gold (skip/remember; unsure excluded) |
| `human_review_priority.jsonl` | your review sheet (`human_action` filled) |
| `gold_report.json` | weak vs human agreement |
| `report.json` | counts / category breakdown |

## Privacy
- Raw `wechat_raw/` is gitignored
- Names → `PeerA` / `PeerB`; phones / wxid redacted
- Do not redistribute raw export

## Regenerate
```bash
python server/scripts/wechat_to_selection_jsonl.py \
  --input server/data/wechat_raw/messages.txt \
  --out-dir server/data/memory_selection
```

## Gold question for human relabel
> 若仍是亲密关系，三个月后还值得记得这句吗？
