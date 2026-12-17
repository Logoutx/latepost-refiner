# Universal API 运行时（Gemini / DeepSeek CLI 与本地网页版）

当你需要批量命令行、本地网页版（非技术同事双击即用）、或使用 **Gemini 原生多模态 PDF / 音频直转精校** 时，使用仓库的 Universal 运行时。

## 快速开始

```bash
npm install
cp .env.example .env   # 填入 GEMINI_API_KEY（或 DEEPSEEK_API_KEY）
```

### 命令行（Gemini 模式——内置 Google Search Grounding，无需 Tavily）

```bash
GEMINI_API_KEY=... node universal/cli.js \
  --provider gemini \
  --profile balanced \
  --files "访谈录音.m4a" "补充记录.pdf" "速记.docx" \
  --topic "<主题>" \
  --date "2026-12" \
  --background "<访谈背景、人物、公司、领域>" \
  --scope refine,logic,summary,timeline \
  --resume \
  --out "<输出目录>"
```

- `--profile balanced`（默认）：`gemini-3.8-flash`（侦察/核实/去重/元数据）+ `gemini-4-hydrogen`（精校/逻辑稿/总结/时间线）。
- `--profile flagship`：写作档升级为 `gemini-4-neon`。
- `--profile lite`：`gemini-3.5-flash-lite` + `gemini-3.8-flash`（极速低成本）。
- `--resume`：基于源文与校对表 SHA-256 哈希跳过已通过审计的阶段；也支持在已有过审精校稿的基础上直接 `--scope summary,timeline --resume` 补跑派生件。
- **多模态直读**：Gemini 模式原生支持 `.mp3`/`.m4a`/`.wav`/`.ogg`/`.flac`/`.aac`/`.webm` 音频逐字直转（含说话人区分），以及在未装 `markitdown` 时直读 `.pdf`。DeepSeek 模式默认复用 `DEEPSEEK_API_KEY` 调用官方 Search/Fetch API（免 Tavily）、OCR API（`.pdf`/`.doc`/`.ppt`/`.pptx`）与 ASR API（≤8 MiB / ≤120s 16-bit PCM `.wav` 或 Ogg Opus `.ogg`；更长音频或其它格式需装 `ffmpeg` 自动转码分段，不含说话人分离）。

### 本地网页版

```bash
npm run web
```

打开本地页面后可在顶部切换 **Gemini**（支持均衡/旗舰/极速档位，内置 Google 搜索）或 **DeepSeek**（默认复用官方 Search/Fetch API，免 Tavily），密钥只在本次运行内存使用、不落盘。

## 隐私与信源提示

- **Gemini Paid Tier**：Google 承诺不将输入用于模型训练，且不受中国境内内容审查静默删段约束；**免费档（Free Tier）**数据可能用于产品改进，涉敏感或需保护信源的访谈请务必使用 Paid Tier 密钥。
- **DeepSeek**：由中国境内公司运营，全文传输至其服务器并受当地法规与内容审查约束，涉敏感访谈请慎用。
