---
name: latepost-refiner
description: >-
  Refine rough interview / Q&A / oral-history transcripts into research-grade Chinese deliverables
  while preserving every factual detail (NOT summarization). Use when the user asks to clean,
  proofread, structure, or “精校/整理/校对” interview transcripts, unify names/brands/terms/speaker
  labels, cross-check entities against public sources, or generate logical-order rewrites, timelines,
  and interview summaries. Supports Antigravity native `run_workflow`, Gemini CLI native subagents
  (no API key needed), and the Universal Gemini / DeepSeek API runtime.
---

# LatePost-Refiner（Gemini CLI & Antigravity 版）

把粗糙的访谈转录稿（语音转写、人工速记或字幕）整理成**可读、可信、可检索**的研究稿。核心原则：**精校不是改写，更不是摘要**——保留说话人的语气、观点与全部事实细节，只去噪音、修错字、补结构，并用确定性审计把关。

> **用中文与用户沟通**，遵守中文排版三规范：全角弯引号 “”（内层 ‘’）、确切计数用阿拉伯数字、中文与英文/数字间加半角空格。

---

## 首选路径：零 API Key 原生执行

无需 `GEMINI_API_KEY`、`DEEPSEEK_API_KEY` 或 `TAVILY_API_KEY`：

1. **在 Antigravity 中（有 `run_workflow` 工具）**：直接调用同目录 [workflow.py](workflow.py) 一键编排并行侦察、联网核实、精校、确定性源比对审计与可选交付物。详见 [references/native-runtime.md](references/native-runtime.md)。
2. **在 Gemini CLI 中（`~/.gemini/skills/latepost-refiner/`）**：使用同目录确定性状态机 `scripts/gemini-native.mjs` 生成各阶段 prompt 并通过 Gemini 原生子代理与内置 Google 搜索完成各阶段，本地 Node 完成合并、校对表、拼接与源比对审计。详见 [references/native-runtime.md](references/native-runtime.md)。
3. **需要批量命令行 / 本地网页版 / 音频直转时**：使用仓库 Universal 运行时（支持 `GEMINI_API_KEY` 内置 Google Search Grounding + PDF/音频多模态直读，或 `DEEPSEEK_API_KEY`）。详见 [references/universal-runtime.md](references/universal-runtime.md)。

---

## 核心纪律：正文不进主上下文

**原始转录全文与检索网页正文只停留在子代理上下文里，用完即丢；主代理只掌握轻量元数据（路径、校对表、`review.md`、`run.json`）。** 不要把整份转录稿贴进主对话。

---

## Step 0 — 开场一次性问清（之后自主跑完）

在一轮交互内集齐所有可直接回答的信息，能从文件名推断的先预填请用户确认，之后中途不打扰：

1. **输出目录**：若本机可读 `~/.config/latepost-refiner/last-output`，先提议该目录作为默认，否则提议 `~/Downloads/<主题>`；确定后写回记住。
2. **背景信息**：受访者、记者/主持人、公司/行业、关键产品与事件；若用户明确口头指定某实体正名（“X/Y 一律写作 Z”），结构化写入 `canonicalOverrides`（`[{ canonical, variants, category }]`），**不要只写进散文背景**。
3. **廉价预检**：
   - `.docx/.pptx/.xlsx/.pdf` 先转为 Markdown（缺转换器时跑一次 `bash "<this skill dir>/scripts/setup-converters.sh"`）；`.srt` 由 `gemini-native.mjs` 自动归一化。
   - 若 `<outputDir>/校对表.md` 已存在且用户未要求重建，自动沿用累积。
4. **确认离散选项**：交付范围 `scope`（`refine` / 可选 `logic`、`summary`、`timeline`）、核实深度 `verifyDepth`（`key` / `deep` / `none`）、原文已有小标题时的 `headingPolicy`（`keep` / `regenerate` / `none`）。

---

## Antigravity 快路径（`run_workflow`）

在 Antigravity 会话中完成 Step 0 后，组装小体积 `Args` 直接调用 `run_workflow`：

```python
run_workflow(
    ScriptPath="<this skill dir>/workflow.py",
    Description="LatePost-Refiner 访谈精校流水线",
    Args={
        "skillDir": "<this skill dir>",
        "topic": "<主题>",
        "date": "2026-12",
        "background": "<采访背景>",
        "outputDir": "/abs/path/to/output",
        "scope": ["refine", "logic", "summary", "timeline"],
        "verifyDepth": "key",
        "headingPolicy": "none",
        "chunkMode": "cost",          # "speed" 适合多文件大稿并行提速
        "canonicalOverrides": [],     # 可选：用户钦定正名
        "files": [
            {
                "path": "/abs/path/to/source.md",
                "label": "访谈 A",
                "speakerHints": "记者=李明；受访者=王某",
                "notes": "",
            }
        ],
    },
)
```

`workflow.py` 会自动完成：
- 模型分层：`scout` / `verify` / `dedup` / `summary` 走 `"flash"`（`gemini-4-hydrogen`），`refine` / `logic` / `timeline` 走 `"inherit"`（当前最强模型，如 `gemini-4-neon`）；
- 确定性合并聚类、弱称呼保护、两把钥匙与汉字原文证据检查、校对表落盘；
- 精校完成后自动调用 `scripts/audit_refined.mjs` 做源比对忠实性审计（含 `content_gap` 标记与源行号/时间码锚点），仅当正文全部过审才生成 `logic` / `summary` / `timeline`；
- 输出 `<out>/review.md` 与 `<out>/run.json`。

---

## Gemini CLI 原生路径（`scripts/gemini-native.mjs`）

在 Gemini CLI 中按 [references/native-runtime.md](references/native-runtime.md) 驱动确定性状态机：
1. `prepare` → 生成 `args.json` 与侦察（或短单文件 `single-pass`）prompt；
2. 并行派发侦察子代理 → `after-scout`；
3. 并行派发联网核实（走 Gemini 原生搜索）与语义同指去重 → `after-verify`（写出 `校对表.md` 与精校 prompt）；
4. 并行派发精校子代理 → `after-refine`（自动确定性拼接分块）；
5. `deliver-prompts`（内置正文发布门禁，未过审则阻断派生件并先修复）→ `after-logic-plan` → `after-deliver`；
6. `audit` → `artifacts`（写出 `review.md` 与 `run.json`）。

---

## 质量红线与收尾交付

- 完整规则见 [references/editorial-spec.md](references/editorial-spec.md)、[references/deliverables.md](references/deliverables.md)、[references/glossary-template.md](references/glossary-template.md)。
- **疑似口误两把钥匙（`〔同指两解〕`）**：替换口播实体的指代必须同时满足【高级别来源】+【上下文吻合】（中文人名还须来源页面直接出现完整汉字）；否则保留口播原形并在首次出现处标 `（音，存疑：或为 <候选>）`，收尾一次性请用户定夺。
- **收尾前必读 `<out>/review.md`**：一次性汇报产出路径、核实结论与剩余待确认问题，不在主对话中粘贴长篇正文。
