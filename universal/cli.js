#!/usr/bin/env node
// ===== Universal CLI =====
// Thin command-line shell over the shared runJob runtime.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JobConfigError, runJob } from './jobs.js'
import { parseInternalDirectory } from '../core/spec.js'

// re-exported for tests (definitions live in jobs.js, the shared runtime)
export { deriveTitle, HEADING_RE } from './jobs.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')

export const HELP_TEXT = `latepost-refiner — 访谈转录精校流水线（Universal API 版：支持 Gemini / DeepSeek）

用法:
  latepost-refiner --files <文件...> --topic <主题> --date <YYYY-MM> [选项]

必填:
  --files <路径...>      一或多份转录（.txt/.md/.srt/.docx/.doc/.pptx/.ppt/.xlsx/.pdf 与音频）；
                         Gemini 版支持 gemini-transcribe-1 音频直转（≤15 分钟含 8 人说话人分离与词级时间戳，
                         超长自动回退至 8 小时纯逐字转写）及 .pdf/.doc/.ppt/.pptx 免装转换器直读；
                         DeepSeek 版支持官方 OCR API（.pdf/.doc/.ppt/.pptx）与 ASR API（≤8 MiB/120s
                         16-bit PCM .wav 或 Ogg Opus .ogg；装 ffmpeg 后自动转码分段，无说话人分离）
  --topic <主题>         公司/人物主题（用于交付物文件名）

引擎与性能:
  --provider <名>        gemini | deepseek（留空自动识别：仅设 GEMINI_API_KEY 走 Gemini，否则走 DeepSeek）
  --profile <档>         Gemini 模型档位：balanced（默认，全 4-hydrogen 分层思考）| flagship（4-hydrogen + 4-neon）| lite（3.5-flash-lite 侦察 + 4-hydrogen 精校）
  --resume               断点续跑：按源文与校对表哈希跳过已通过审计的侦察/精校阶段，也支持直接补跑总结/时间线/逻辑稿
  --no-direct            关闭 API 单轮直通快路径，回退传统多轮 Read/Write 工具循环（仅排查用）

常用:
  --out <目录>           输出根目录（默认 ~/Downloads/<主题>）
  --date <YYYY-MM>       采访时间（写入抬头）
  --background <文本>     采访背景（指导侦察/核实）
  --background-file <路径> 从文件读取背景（背景较长时用）
  --metadata-catalog <路径> 既有人物/机构规范名 JSON，供目录元数据统一写法
  --internal-directory <路径> 内部通讯录名单（纯文本，每行一个姓名，# 开头为注释，姓名后可跟部门等列）。
                         飞书 ASR 常把听不清的名字写成上传方同事名，命中名单的人名会被标为存疑并强制
                         联网+上下文核实（名单只作存疑依据，不作白名单）。文件只在本地读取，内容绝不进入
                         prompt、输出或仓库——请放在仓库外或 local/ 目录（已 gitignore）
  --scope <清单>         refine,logic,summary,timeline（逗号分隔；默认 refine）
  --verify <档>          key | deep | none（默认 key）
  --heading-policy <策略> none | keep | regenerate（默认 none）
  --chunk <模式>         speed | cost | off（默认 cost=每份单代理，但对超长稿会自动按发言轮边界分段精校，防止把长稿
                         压成摘要；speed 把大文件拆块并行，多文件批量提速、更费额度；off=彻底关闭一切分块，含上面的
                         自动分段）
  --chunk-size <N>       分块实验旋钮：显式指定每块目标正文字数，块数=ceil(全文字数/N)，覆盖自动分段的字数与 speed
                         的块数；N 须为 ≥2000 的整数（--chunk off 仍优先、不分块）。所有分块都不会把一段问句切在块尾
                         （问句与其回答留在同一块）
  --skill-dir <目录>     references/ 所在目录（默认仓库 claude-code-skill/）
  --prior-glossary <路径> 外部校对表作为往次记忆种子（默认自动读 <输出>/校对表.md；累积仍写回 <输出>/校对表.md）
  --concurrency <N>      并发上限（默认 min(16, 核数-2)）
  --fresh                忽略既有 校对表.md 与断点缓存，从零重建
  --no-annotate          检出内容缺口时不往成稿里插「内容缺口」标记（默认会插，便于读者看到缺失）
  --no-anchors           不往成稿各小节插源锚点注释（默认会插：<!-- 源 L25-L38 · 08:00-12:05 -->，
                         渲染不可见；引文可循此跳回源文件行号与录音时间）
  --no-run-log           不记录本次运行（默认会追加一行到 ~/.config/latepost-refiner/runs.jsonl：
                         时间/token 用量/估算成本）
  --dev-trace            开发模式，记录说话人链路详细过程到 .dev-trace/，仅用于开发排查（也可设 REFINER_DEV_TRACE=1）
  --allow-audit-fail     正文发布门禁未过（忠实性/接缝/清理/排版，定点修复后仍 hard）时，若成稿已生成，
                         仍以退出码 0 结束（默认退出 1）。主成稿照样落盘、派生产物暂停；请查 review.md / run.json
                         的 auditFailed 与 derivativesSkipped 字段逐份核对。逻辑稿自身审计失败不能用此参数豁免

密钥（环境变量，或仓库根目录 .env）:
  GEMINI_API_KEY         Gemini 版必填——内置 Google Search Grounding + URL Context，无需 Tavily/Serper/Jina
  DEEPSEEK_API_KEY       DeepSeek 版必填——精校全程及默认 Search/Fetch/OCR/ASR 工具 API 共用（免 Tavily）
  TAVILY_API_KEY         可选——DeepSeek 版优先覆盖搜索后端（适合英文/海外信源；失败时自动回退）
  SERPER_API_KEY         可选——DeepSeek 版未设 Tavily 时的优先覆盖搜索后端（失败时回退 DeepSeek Search）
  JINA_API_KEY           可选——DeepSeek 版设为首选网页正文提取器；未设时默认先走 DeepSeek Fetch，再回退 Jina/本地安全抓取
  ⚠ 信源提示            Gemini Paid Tier 承诺不用于模型训练且无境内审查；Gemini 免费档数据可能用于产品改进。
                         DeepSeek 由中国境内公司运营，全文受当地法规与内容审查约束，涉敏感话题请慎用。
`

// ---------- argv ----------
// Flags take one value, except --files (variadic) and boolean --fresh.
export function parseArgs(argv) {
  const out = { files: [] }
  const variadic = { '--files': 'files' }
  const booleans = { '--fresh': 'fresh', '--resume': 'resume', '--no-direct': 'noDirect', '--no-annotate': 'noAnnotate', '--no-anchors': 'noAnchors', '--no-run-log': 'noRunLog', '--allow-audit-fail': 'allowAuditFail', '--dev-trace': 'devTrace', '--help': 'help', '-h': 'help' }
  const aliases = {
    '--out': 'outputDir', '--outputDir': 'outputDir', '--output-dir': 'outputDir',
    '--skill-dir': 'skillDir', '--skillDir': 'skillDir',
    '--verify': 'verifyDepth', '--heading-policy': 'headingPolicy',
    '--background-file': 'backgroundFile',
    '--metadata-catalog': 'metadataCatalogPath',
    '--internal-directory': 'internalDirectoryPath',
    '--chunk': 'chunkMode', '--chunk-size': 'chunkSize', '--prior-glossary': 'priorGlossaryPath',
    '--provider': 'provider', '--profile': 'geminiProfile', '--gemini-profile': 'geminiProfile',
  }
  let i = 0
  while (i < argv.length) {
    const tok = argv[i]
    if (tok === '--models') throw new JobConfigError('各引擎使用固定模型分层，CLI 不支持 --models（Gemini 可用 --profile balanced|flagship|lite）')
    if (booleans[tok]) { out[booleans[tok]] = true; i++; continue }
    if (variadic[tok]) {
      const key = variadic[tok]; i++
      while (i < argv.length && !argv[i].startsWith('--')) { out[key].push(argv[i]); i++ }
      continue
    }
    if (tok.startsWith('--')) {
      const key = aliases[tok] || tok.replace(/^--/, '')
      out[key] = argv[i + 1]; i += 2; continue
    }
    i++ // stray positional — ignore
  }
  return out
}

export const parseScope = (s) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : ['refine'])

// --chunk-size <N>: explicit 正文字数-per-chunk target for chunk-size experiments. N must be a positive integer
// ≥ 2000 — below that a "chunk" is smaller than a single sub-heading section and would shred the transcript, so it
// is rejected loudly (JobConfigError → CLI exits 2 with the message). Absent → undefined (no override).
export const CHUNK_SIZE_MIN = 2000
export function parseChunkSize(v) {
  if (v == null) return undefined
  const n = Number(v)
  if (!Number.isInteger(n) || n < CHUNK_SIZE_MIN) {
    throw new JobConfigError(`--chunk-size 需为 ≥ ${CHUNK_SIZE_MIN} 的整数（每块目标正文字数），收到「${v}」`)
  }
  return n
}

export function buildRunParams(a, { env = process.env } = {}) {
  const topic = a.topic || 'untitled'
  const outputDir = path.resolve(a.outputDir && a.outputDir.trim() ? a.outputDir : `${env.HOME}/Downloads/${topic}`)
  const skillDir = path.resolve(a.skillDir || path.join(REPO_ROOT, 'claude-code-skill'))
  const date = a.date || ''
  let background = a.background || ''
  if (a.backgroundFile) {
    const backgroundPath = path.resolve(a.backgroundFile)
    try {
      background = fs.readFileSync(backgroundPath, 'utf8').trim()
    } catch (e) {
      throw new JobConfigError(`无法读取背景文件 ${backgroundPath}：${e.message}`)
    }
  }
  let metadataCatalog
  if (a.metadataCatalogPath) {
    const catalogPath = path.resolve(a.metadataCatalogPath)
    try {
      metadataCatalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'))
    } catch (e) {
      throw new JobConfigError(`无法读取元数据目录 ${catalogPath}：${e.message}`)
    }
    if (!metadataCatalog || typeof metadataCatalog !== 'object' || Array.isArray(metadataCatalog)) {
      throw new JobConfigError(`元数据目录 ${catalogPath} 必须是 JSON 对象`)
    }
  }

  let internalDirectory
  if (a.internalDirectoryPath) {
    const dirPath = path.resolve(a.internalDirectoryPath)
    let dirText
    try {
      dirText = fs.readFileSync(dirPath, 'utf8')
    } catch (e) {
      throw new JobConfigError(`无法读取内部通讯录 ${dirPath}：${e.message}`)
    }
    internalDirectory = parseInternalDirectory(dirText)
    if (!internalDirectory.length) throw new JobConfigError(`内部通讯录 ${dirPath} 未解析出任何姓名（每行一个姓名，# 开头为注释）`)
  }

  return {
    provider: a.provider || undefined,
    geminiProfile: a.geminiProfile || undefined,
    apiKey: env.DEEPSEEK_API_KEY,
    geminiKey: env.GEMINI_API_KEY,
    tavilyKey: env.TAVILY_API_KEY,
    serperKey: env.SERPER_API_KEY,
    jinaKey: env.JINA_API_KEY,
    topic,
    date,
    background,
    metadataCatalog,
    internalDirectory,
    outputDir,
    skillDir,
    scope: parseScope(a.scope),
    verifyDepth: a.verifyDepth || 'key',
    headingPolicy: a.headingPolicy || 'none',
    chunkMode: a.chunkMode === 'speed' ? 'speed' : (a.chunkMode === 'off' ? 'off' : undefined),   // 'off' disables ALL chunking incl. auto
    chunkSize: parseChunkSize(a.chunkSize),   // --chunk-size <N>：显式每块目标字数，覆盖自动分段字数与 speed 计数（≥2000 整数）

    fresh: !!a.fresh,
    resume: !!a.resume,
    directMode: a.noDirect ? false : undefined,
    annotate: a.noAnnotate ? false : undefined,
    anchors: a.noAnchors ? false : undefined,   // default on: sections get invisible source anchors
    runLog: a.noRunLog ? false : undefined,     // default on: appends one line to ~/.config/latepost-refiner/runs.jsonl
    priorGlossaryPath: a.priorGlossaryPath ? path.resolve(a.priorGlossaryPath) : undefined,
    devTrace: a.devTrace || env.REFINER_DEV_TRACE === '1' || undefined,   // 开发排查用，默认关闭
    files: (a.files || []).map((p) => ({ path: path.resolve(p) })),
    concurrency: a.concurrency ? Number(a.concurrency) : undefined,
  }
}

const list = (xs) => xs.map((x) => (typeof x === 'string' ? x : (x.path || JSON.stringify(x)))).join('、')

// SF-6 — the process exit code, factored out so it is unit-testable without spawning the CLI.
//   · a pipeline error → always 1
//   · audit gate left a file still-hard after candidate repair → 1 by default; with allowAuditFail AND ≥1 成稿 produced
//     (so the ONLY failure is auditFailed and the run otherwise succeeded) → 0
//   · otherwise → 0
// The products are written to disk regardless of the exit code; callers should inspect run.json / review.md's
// auditFailed field, not the exit code, to decide per-file follow-up.
export function computeExitCode(result, { allowAuditFail = false } = {}) {
  if (result.error) return 1
  if (result.execution && result.execution.status === 'failed') return 1
  if ((result.failed || []).length > 0) return 1
  // P7 fail-loud: an audit that could NOT run (deliverables unaudited) always exits 1. This is NOT bypassable
  // by --allow-audit-fail: that flag means "the audit ran and found a hard issue I accept", a different decision
  // from "the audit never ran, so nothing was verified". An unverified run must never masquerade as success.
  if ((result.auditUnavailable || []).length > 0) return 1
  if ((result.logicFailed || []).length > 0) return 1
  const auditFailed = (result.auditFailed || []).length > 0
  if (!auditFailed) return 0
  const producedOutput = (result.refined || []).length > 0
  return (allowAuditFail && producedOutput) ? 0 : 1
}

export function printRunSummary(r) {
  if (r.execution && r.execution.failure) {
    const f = r.execution.failure
    console.error(`\n执行失败 [${f.code || 'UNKNOWN'}]${f.retryable ? '（可重试）' : '（不可整单自动重试）'}：${f.message || ''}`)
  }
  if (r.error) {
    console.error(`\n流水线未执行：${r.error}`)
    console.error(`Review queue：${r.reviewPath}`)
    console.error(`Run manifest：${r.manifestPath}`)
    return
  }

  if (r.glossaryPath) console.error(`\n校对表已写入：${r.glossaryPath}`)

  if (r.audit && r.audit.files) {
    const bad = r.audit.files.filter((f) => f.status === 'fail')
    if (bad.length) console.error(`\n⚠ 成稿质量抽查未过 ${bad.length} 份：` + bad.map((f) => `${path.basename(f.file)}（${f.failed.join('/')}）`).join('、'))
    // M5: 逐节复核 headline — how many ## sections carry a soft mutation/name flag needing manual cross-check.
    let flagged = 0, total = 0
    for (const f of r.audit.files) { const ss = f.sections || []; total += ss.length; flagged += ss.filter((s) => (s.flags || []).length).length }
    if (flagged > 0) console.error(`\n逐节复核：${flagged} 节需人工对照（共 ${total} 节）——见 review.md「逐节复核清单」`)
  }
  if ((r.crossFileConflicts || []).length) console.error(`\n⚠ 跨文件互证：${r.crossFileConflicts.length} 处同实体数值冲突（各份内部都合规，疑跨文件口径不一）——见 review.md「跨文件互证」`)
  if ((r.auditUnavailable || []).length) console.error(`\n⛔ 审计未能运行 ${r.auditUnavailable.length} 份——本次运行判定为失败：这些成稿未经审计，不可视为通过；请求的总结/时间线/逻辑稿已暂停。主成稿已落盘但未经核验，请人工运行 audit_refined.mjs 核验后再采信：` + r.auditUnavailable.map((x) => x.label || path.basename(x.path || '')).join('、') + `\n  （退出码 1，且 --allow-audit-fail 不能豁免——“审计没跑”与“审计跑了但有硬伤”是两回事）`)
  if ((r.auditFailed || []).length) console.error(`\n⚠ 审计门禁未过（候选修复后仍 hard，或当前运行时不支持安全自动修复）：` + r.auditFailed.map((x) => `${path.basename(x.path)}（${x.findings.join('/')}）`).join('、') + `\n  （成稿等产物已生成、照常落盘；默认退出码 1，加 --allow-audit-fail 则退出 0——请查 review.md / run.json 的 auditFailed 字段逐份核对）`)
  if ((r.logicFailed || []).length) console.error(`\n⚠ 逻辑顺序稿审计未过：` + r.logicFailed.map((x) => `${path.basename(x.path || '')}（${(x.findings || []).join('/')}）`).join('、') + `\n  （精校主成稿不受影响；失败逻辑稿不可作为合格附件，退出码 1，且 --allow-audit-fail 不豁免）`)
  for (const an of r.annotations || []) {
    if (an.inserted && an.inserted.length) {
      console.error(`⚠ 内容缺口：${path.basename(an.path)} 已插入 ${an.inserted.length} 处标记（` + an.inserted.map((g) => `源第 ${g.startLine}-${g.endLine} 行 约 ${g.chars} 字`).join('；') + '）——疑被模型无声略过，可对照源文件补回或重精校该段')
    }
  }

  if ((r.anchors || []).length) {
    const n = r.anchors.reduce((s, a) => s + a.updated.length, 0)
    console.error(`源锚点：${r.anchors.length} 份成稿共 ${n} 个小节已标注源行号${r.anchors.some((a) => a.updated.some((u) => u.ts)) ? '与录音时间' : ''}`)
  }

  const mins = ((r.durationMs || 0) / 60000).toFixed(1)
  console.error(`\n===== 完成（${mins} 分钟）=====`)
  console.error(`精校成稿：${(r.refined || []).length} 份`)
  for (const rr of r.refined || []) console.error(`  ✓ ${rr.outPath || rr.path}`)
  if ((r.failed || []).length) console.error(`⚠ 未完成（需手动补做）：${list(r.failed)}`)
  if ((r.incomplete || []).length) console.error(`⚠ 旧版 incomplete 标记（请按源比对审计重新核验）：${r.incomplete.map((x) => `${x.path}${x.note ? `（${x.note}）` : ''}`).join('；')}`)
  if ((r.unchecked || []).length) console.error(`⚠ 源比对审计未核（请人工运行审计后再采信）：${list(r.unchecked)}`)
  if ((r.scoutSuspect || []).length) console.error(`⚠ 侦察疑损坏（成稿正常，但校对表该份不可靠，网络稳定后可重扫）：${r.scoutSuspect.join('、')}`)
  if ((r.headingConflicts || []).length) console.error(`⚠ 源文件已带小标题但 headingPolicy=none：${r.headingConflicts.join('、')}——可用 --heading-policy keep|regenerate 重跑该份`)
  if ((r.suspectedDuplicates || []).length) console.error(`⚠ 疑似同指（已写入校对表“疑似同指”节，待人工确认，未自动合并）：${r.suspectedDuplicates.map((s) => (s.members || []).join('／')).join('；')}`)
  if ((r.networkUnverified || []).length) console.error(`⚠ 因网络故障未核实 ${r.networkUnverified.length} 项——网络恢复后可重跑核实`)
  if (r.logic && r.logic.length) {
    console.error(`逻辑顺序稿：${r.logic.filter((l) => l.path).length}/${r.logic.length} 份`)
    for (const l of r.logic) if (l.path) console.error(`  ✓ ${l.path}`)
    const miss = r.logic.filter((l) => l.missingSections && l.missingSections.length)
    if (miss.length) console.error(`  ⚠ 疑漏小标题：${miss.map((l) => `${l.label}:${l.missingSections.join('/')}`).join('；')}`)
  }
  if (r.summary) console.error(`访谈总结：${typeof r.summary === 'string' ? r.summary.split('\n')[0] : '已生成'}`)
  if (r.timeline) console.error(`时间线：${typeof r.timeline === 'string' ? r.timeline.split('\n')[0] : '已生成'}`)
  if ((r.openQuestions || []).length) {
    console.error(`\n收尾待问（${r.openQuestions.length} 项）：`)
    for (const q of r.openQuestions) console.error(`  · ${typeof q === 'string' ? q : JSON.stringify(q)}`)
  }
  console.error(`\nReview queue：${r.reviewPath}`)
  console.error(`Run manifest：${r.manifestPath}`)

  const u = r.usage || { agents: 0, input: 0, output: 0, cacheRead: 0, failed: 0 }
  const thoughtNote = u.thoughts ? `（含思考 ${u.thoughts.toLocaleString()}）` : ''
  console.error(`\n用量：${u.agents} 个代理调用${u.failed ? `（${u.failed} 失败）` : ''} · 输入 ${u.input.toLocaleString()} / 输出 ${u.output.toLocaleString()}${thoughtNote} tok · 缓存读 ${(u.cacheRead || 0).toLocaleString()}`)
  if (r.groundingTelemetry && r.groundingTelemetry.groundingCalls) {
    console.error(`Google Search Grounding：${r.groundingTelemetry.groundingCalls} 次核实 · ${r.groundingTelemetry.webSearchQueries} 次检索 · ${r.groundingTelemetry.uniqueUrls} 个独立信源页面`)
  }
  if (r.resumed && ((r.resumed.scoutReused || []).length || (r.resumed.refinedReused || []).length)) {
    console.error(`断点续跑：复用侦察 ${(r.resumed.scoutReused || []).length} 份 · 复用已过审精校 ${(r.resumed.refinedReused || []).length} 份`)
  }

  if (r.runLog && r.runLog.path) console.error(`运行日志：已追加 ${r.runLog.path}（第 ${r.runLog.lineCount} 行）`)
}

async function main() {
  const a = parseArgs(process.argv.slice(2))

  if (a.help || process.argv.length <= 2) {
    process.stdout.write(HELP_TEXT)
    process.exit(process.argv.length <= 2 ? 1 : 0)
  }

  if (!a.files.length) { console.error('错误：至少需要一个 --files'); process.exit(2) }

  let params
  try {
    params = buildRunParams(a)
  } catch (e) {
    if (e && e.code === 'CONFIG_ERROR') { console.error('错误：' + e.message); process.exit(2) }
    throw e
  }

  let result
  try {
    result = await runJob(params, {
      onPhase: (t) => process.stderr.write(`\n▸ ${t}\n`),
      onLog: (m) => process.stderr.write(`  ${m}\n`),
      onNotice: (m) => console.error(m),
    })
  } catch (e) {
    if (e && e.code === 'CONFIG_ERROR') { console.error('错误：' + e.message); process.exit(2) }
    throw e
  }

  printRunSummary(result)
  process.exit(computeExitCode(result, { allowAuditFail: !!a.allowAuditFail }))
}

// Run only when invoked as the entry script (so tests can import the helpers above).
const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isEntry) main().catch((e) => { console.error('\n致命错误：', e.stack || e.message); process.exit(1) })
