# Gemini CLI & Antigravity 原生运行时（零 API Key）

本路径运行在已登录的 **Gemini CLI** 或 **Antigravity** 环境中，**不需要 `GEMINI_API_KEY`、`DEEPSEEK_API_KEY` 或 `TAVILY_API_KEY`**。

## 安装

- **Gemini CLI**：
  ```bash
  gemini skills install https://github.com/Logoutx/latepost-refiner --path gemini-skill/latepost-refiner
  # 或本地开发链接：
  gemini skills link ./gemini-skill/latepost-refiner --scope user
  ```
- **Antigravity**：将 `gemini-skill/latepost-refiner/` 放入 `~/.gemini/config/skills/latepost-refiner/` 或项目 `.agents/skills/latepost-refiner/`。

## 阶段分工与模型分层

| 阶段 | 执行位置 | 默认模型建议 | Antigravity `run_workflow` tier |
|---|---|---|---|
| Pre-flight / SRT 归一化 / 合并聚类 | 本地 `scripts/gemini-native.mjs`（零模型调用） | — | — |
| Scout（侦察） | 原生子代理（每份并行） | `gemini-4-hydrogen`（low） | `flash` |
| Verify（联网核实） | 原生子代理 + 内置搜索（无需 Tavily） | `gemini-4-hydrogen`（medium） | `flash` |
| Dedup（语义同指排查） | 原生子代理 | `gemini-4-hydrogen`（medium） | `flash` |
| Refine（逐份精校） | 原生子代理（长稿可选 `chunkMode: "speed"` 并行） | `gemini-4-neon`（high） | `inherit` |
| Audit & Anchors（源比对审计） | 本地 `scripts/audit_refined.mjs`（零模型调用） | — | — |
| Logic（逻辑重排） | 两段式 `logic-plan` → 确定性方案审计 → `logic` 写作 | `gemini-4-neon`（high） | `inherit` |
| Summary（总结） | 原生子代理 | `gemini-4-hydrogen`（high） | `flash` |
| Timeline（时间线） | 原生子代理（走内置搜索） | `gemini-4-neon`（high） | `inherit` |
| Review / Manifest | 本地 `universal/artifacts.js` | — | — |

可在 `args.geminiModels` 中按阶段覆盖模型配置，例如：

```json
{
  "geminiModels": {
    "refine": { "model": "gemini-4-hydrogen", "thinking_level": "high", "antigravity_model": "flash" }
  }
}
```

## 方式一：Antigravity `run_workflow` 一键编排

直接运行同目录 `workflow.py`（见 `SKILL.md` 的 `Args` 示例），所有阶段与确定性门禁自动衔接，结束返回 `reviewPath`、`manifestPath` 与 `auditFailed`。

## 方式二：Gemini CLI 手动分步驱动 `gemini-native.mjs`

1. 准备参数文件 `run-args.json` 后运行：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" prepare --args run-args.json
   ```
   产出 `<out>/_gemini-native/args.json`、`prompt-manifest.json` 及 `prompts/*.txt`。
2. 逐一派发 Scout 子代理，结果保存为 `findings.json`，运行：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" after-scout \
     --args <out>/_gemini-native/args.json --findings findings.json
   ```
3. 派发 Verify（内置搜索）与 Dedup 子代理，保存 `verified.json` 与 `dedup.json`，运行：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" after-verify \
     --args <out>/_gemini-native/args.json \
     --state <out>/_gemini-native/state-after-scout.json \
     --verified verified.json --dedup dedup.json
   ```
   此时 `<out>/校对表.md` 已落盘。
4. 派发 Refine 子代理（每份或每块），保存 `refined.json`，运行：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" after-refine \
     --args <out>/_gemini-native/args.json \
     --state <out>/_gemini-native/state-after-verify.json \
     --refined refined.json
   ```
5. 生成派生产物 prompt（内置正文发布门禁；未过审自动阻断）：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" deliver-prompts \
     --args <out>/_gemini-native/args.json \
     --state <out>/_gemini-native/state-after-refine.json
   ```
   若含 `logic`，先跑 `logic-plan` 并执行 `after-logic-plan`，再跑 `logic`/`summary`/`timeline`，然后执行 `after-deliver`。
6. 最终确定性审计与交付报告：
   ```bash
   node "<this skill dir>/scripts/gemini-native.mjs" audit \
     --args <out>/_gemini-native/args.json --result <out>/_gemini-native/result.json
   node "<this skill dir>/scripts/gemini-native.mjs" artifacts \
     --args <out>/_gemini-native/args.json --result <out>/_gemini-native/result-audited.json
   ```
7. 先读 `<out>/review.md`，向用户一次性汇报交付物路径、核实结论与剩余待确认问题。
