# LatePost-Refiner

为《晚点 LatePost》日常工作需求制作，把粗糙的访谈转录稿（语音转写或人工速记）整理成可读、可信、可检索的研究稿。

原则：**精校不是改写，更不是摘要**。说话人的语气、观点、每一个事实都留着，只去噪音、修错字、补结构。

- 删口头禅、理顺口语；
- 联网核实修正音转写弄错的人名、术语；
- （可选）根据逻辑重排 QA、做访谈总结、结合公开信息生成时间线。

## 同一个逻辑，四个模型

| 模型 | 用哪个 | 订阅 / API |
|---|---|---|
| Claude | Claude Code 技能 | 走 Claude 订阅 |
| Codex | Codex 技能 | 走 Codex 订阅 |
| Gemini | Gemini CLI / Antigravity 技能，或 命令行 / 本地网页版 | 技能版零 Key（走订阅 / `run_workflow`）；API 版填 `GEMINI_API_KEY`（内置 Google Search Grounding 无需 Tavily；音频走 `gemini-transcribe-1`，PDF/Office 走 Gemini 4 直读） |
| DeepSeek | 命令行 或 本地网页版 | DeepSeek API（仅填 `DEEPSEEK_API_KEY` 即可：默认复用官方 Search/Fetch API 免 Tavily，另支持 OCR API 与 ASR API；可选填 `TAVILY_API_KEY` / `SERPER_API_KEY` 优先覆盖搜索，未配置任何搜索 Key 时联网核实与时间线降级为不联网） |

## 安装

最简单的就是把仓库地址发给 Claude Code / Codex / Gemini CLI / Antigravity，说“安装这个技能”。

或者从 [Releases](https://github.com/Logoutx/latepost-refiner/releases/latest) 按模型下载：

| 下载 | 怎么用 |
|---|---|
| [latepost-refiner-claude-skill.zip](https://github.com/Logoutx/latepost-refiner/releases/download/latest/latepost-refiner-claude-skill.zip) | 解压出的 `latepost-refiner/` 拖进 `~/.claude/skills/` |
| [latepost-refiner-codex-skill.zip](https://github.com/Logoutx/latepost-refiner/releases/download/latest/latepost-refiner-codex-skill.zip) | 解压出的 `latepost-refiner/` 拖进 Codex 的技能目录 |
| [latepost-refiner-gemini-skill.zip](https://github.com/Logoutx/latepost-refiner/releases/download/latest/latepost-refiner-gemini-skill.zip) | 解压出的 `latepost-refiner/` 拖进 `~/.gemini/skills/`（Gemini CLI）或 `~/.gemini/config/skills/`（Antigravity） |
| [latepost-refiner-deepseek-mac.zip](https://github.com/Logoutx/latepost-refiner/releases/download/latest/latepost-refiner-deepseek-mac.zip) | Mac 免安装本地网页版（支持 Gemini & DeepSeek 双引擎）：解压后**右键打开** `启动.command`（只第一次要右键），浏览器自动打开本地页面；Apple Silicon / Intel 自动适配，不需要 Node、不需要 Homebrew，key 填在网页里不落盘 |

开发者手动方式：

**Claude Code 技能**
git clone 后：`ln -s "$(pwd)/claude-code-skill" ~/.claude/skills/latepost-refiner`

**Codex 技能**
技能目录 `codex-skill/latepost-refiner/`，接入方式见其 SKILL.md。

**Gemini CLI / Antigravity 技能**
- Gemini CLI：`gemini skills link "$(pwd)/gemini-skill/latepost-refiner" --scope user`
- Antigravity：`ln -s "$(pwd)/gemini-skill/latepost-refiner" ~/.gemini/config/skills/latepost-refiner`（内置 `workflow.py` 支持 `run_workflow` 一键并行编排）

**Universal API 版（Gemini / DeepSeek · 命令行 / 本地网页，需 Node 20+）**
`npm install`；`cp .env.example .env` 填 `GEMINI_API_KEY` 或 `DEEPSEEK_API_KEY`；
- Gemini（内置 Google Search Grounding + PDF/音频多模态直读 + `--resume` 断点续跑）：
  `node universal/cli.js --provider gemini --files 访谈.m4a 补充.pdf --topic … --resume`
- DeepSeek（默认复用官方 Search/Fetch API，免 Tavily；支持 OCR/ASR 工具 API）：
  `node universal/cli.js --provider deepseek --files … --topic …`
- 本地网页版：`npm run web`
docx/srt 开箱即用；未装 `markitdown` 时，Gemini 4 与 DeepSeek OCR 均支持直读 `.pdf/.doc/.ppt/.pptx`（`.xlsx` 仍需 `markitdown`，可跑 `bash scripts/setup-converters.sh`）。音频方面，Gemini 版走专用 `gemini-transcribe-1`（支持最长 8 小时、≤15 分钟 8 人说话人分离与词级时间戳，~$0.19/小时）；DeepSeek 版走官方 ASR API（原生限 ≤8 MiB / ≤120s 16-bit PCM `.wav` 或 Ogg Opus `.ogg`；更长音频或其他格式装 `ffmpeg` 后自动转码分段，不含说话人分离）。

## 如何工作

精校不是把全文喂给一个大模型，而是拆成几步，每步配一个够用的模型（API 版还启用了**前缀缓存对齐 + 单轮直通快路径 + 哈希断点续跑 `--resume`**）：

| 步骤 | 做什么 | Claude 版 | Codex 版 | Gemini 版 | DeepSeek 版 |
|---|---|---|---|---|---|
| 侦察 | 每份转录并行读一遍，抽取人名、品牌、术语、发言人与待核实项 | Haiku | gpt-6-luna（medium） | gemini-4-hydrogen（low，API 单轮直通） | deepseek-flash（API 单轮直通） |
| 合并聚类 | 纯 JS 按真名合并；“X 总”等敬称不与未经确认的同名对象乱并 | 不调模型 | 不调模型 | 不调模型 | 不调模型 |
| 联网核实 | 分批查询公开资料，核实关键人名、公司、产品和术语的标准写法 | Sonnet | gpt-6.1-terra（medium） | gemini-4-hydrogen（medium），内置 Google Search Grounding + URL Context | deepseek-flash，默认走 DeepSeek Search/Fetch API（免 Tavily，可选 Tavily/Serper 覆盖） |
| 同指去重 | 找出写法不同但实际指向同一对象的实体，例如同音人名、简称和口号的不同转写 | Sonnet | gpt-6.1-terra（medium） | gemini-4-hydrogen（medium，单轮直通） | deepseek-flash（单轮直通） |
| 精校 | 逐份精校：删除口癖和无意义重复、修复 ASR 噪声、增加小标题，并按校对表统一写法 | Opus | gpt-6.3-astra（low） | API 默认 gemini-4-hydrogen（可选 flagship `gemini-4-neon`），超过 24,000 字自动分块，Turn IR v2 单轮直通 | deepseek-v4-pro；超过 10,000 字自动分块，Turn IR v2 单轮直通 |
| 源比对审计 | 纯 JS 比对源文与精校稿，检查压缩、内容缺口、数字漂移和结尾遗漏；完整性由此判定 | 不调模型 | 不调模型 | 不调模型 | 不调模型 |
| 审计修复 | 审计标出硬问题时自动定点修复，只改点名位置、不重写全文；修不好就在成稿插入可见的内容缺口标记、写进 review.md | Opus | gpt-6.3-astra（low） | gemini-4-hydrogen / gemini-4-neon | deepseek-v4-pro |
| 逻辑重排（可选） | 在不改写正文的前提下，把问答从录音顺序重排为叙事顺序，并通过逐段对应审计 | Opus | gpt-6.3-astra（low） | gemini-4-hydrogen / gemini-4-neon | deepseek-v4-pro |
| 总结（可选） | 从精校稿生成分类要点、核心判断和金句，不以总结替代完整精校稿 | Opus | gpt-6.1-terra（medium） | gemini-4-hydrogen（high） | deepseek-v4-pro |
| 时间线（可选） | 结合精校稿和公开资料，整理人物、公司、产品与事件的发展时间线 | Opus | gpt-6.2-sol（medium） | gemini-4-hydrogen / gemini-4-neon（high），内置 Google Search Grounding | deepseek-v4-pro，默认走 DeepSeek Search/Fetch API |

## 架构

逻辑只写一遍，放在 `core/`；每个版本只加一层运行时引擎。prompt、schema、编辑规范、纯逻辑、流水线约 90% 只写一次。

```
core/                所有逻辑的唯一出处
  spec.js            schema、编辑规范、全部纯逻辑（实体聚类、合并、校对表渲染、人名保护、乱码识别……）
  prompts.js         缓存前缀对齐的 prompt builder + API 单轮直通快路径 prompt
  pipeline.js        runPipeline(A, engine)：流水线主体，支持直通快路径与断点续跑
  meta.js            Workflow 元信息
engines/             Universal API 引擎层（Claude Code 版的引擎是 Workflow 全局，见 build/bootstrap-cc.js）
  shared.js          共享后置校验、振荡保护、JSON/围栏提取与并发控制
  gemini.js          Gemini 引擎（@google/genai）：内置 Google Search Grounding、thoughtSignature 透传、隐式缓存观测、`gemini-transcribe-1` 音频直转与 PDF/Office 直读
  deepseek.js        DeepSeek 引擎（OpenAI 兼容接口 + DeepSeek Search/Fetch/OCR/ASR，可选 Tavily/Serper/Jina）
  fileops.js         Read/Write/Edit/Concat 工具实现，带沙箱限制
build/build-cc.mjs   把 core 和 Claude Code 引擎打包成自包含的 workflow.js
build/sync-skills.mjs 单源同步所有技能目录的共享文件副本
claude-code-skill/   Claude Code 版（workflow.js 是 build 产物，别手改）
codex-skill/         Codex 版（latepost-refiner/ 下自带一份 core/ 同步副本）
gemini-skill/        Gemini CLI & Antigravity 版（自带 workflow.py 与 gemini-native.mjs）
universal/           命令行 + 本地网页 + 单文件 App + 断点续跑（checkpoint.js）
```

**改了逻辑**：改 `core/*`，跑 `npm run sync:skills && npm run build:cc`，别手改 `workflow.js` 或同步副本（build 产物，下次构建会覆盖）。

## 数据去向与信源保护

选版本就是选转录全文发给谁。

- Gemini 版（Google，美国）：绑定计费的 **Paid Tier** 承诺不将输入用于模型训练，且不受中国境内内容审查静默删段约束；Google AI Studio **免费档（Free Tier）**数据可能用于改进产品，涉敏感或需保护信源的访谈请务必使用 Paid Tier 密钥或企业订阅。
- DeepSeek 版：DeepSeek 由中国境内公司运营，全文将传输至其服务器处理，受当地法规约束（含内容审查）。审查即意味着内容被服务端读取——本工具曾实测：一段敏感内容被某境内服务商的策略层无声删除（这正是内容缺口检测存在的原因）。
- Claude / Codex 版：Anthropic、OpenAI 由美国公司运营，同样是把全文交给第三方——只是司法辖区与审查机制不同。
