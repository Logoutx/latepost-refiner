// ===== DeepSeek engine (Universal build) =====
// Satisfies core's 5-primitive engine interface against DeepSeek's OpenAI-compatible Chat
// Completions API, so the same core/ prompts, schemas, and pipeline run unchanged. DeepSeek is
// the ONLY API provider the Universal edition supports — Claude runs via the Claude Code skill,
// not this engine. Everything here is hard-wired to DeepSeek; there is no provider selection.
//
// Fixed CLI defaults (internal programmatic callers may explicitly override a stage between these model ids):
//   • Endpoint  https://api.deepseek.com ; key from DEEPSEEK_API_KEY.
//   • Models    deepseek-flash (DeepSeek-V4.1-Flash-1214; legacy aliases deepseek-v4-flash /
//               deepseek-v4-flash-vision-exp are accepted and normalized) for the mechanical tiers
//               (scout/check/dedup/stitch → haiku/sonnet), and deepseek-v4-pro for the judgment tiers
//               (refine/logic/summary/timeline → opus).
//               V4 defaults to thinking mode; tool-call turns therefore replay reasoning_content.
//   • Web       Job-scoped runtime: Tavily / Serper (when explicitly set) → DeepSeek Search API
//               (reusing DEEPSEEK_API_KEY); fetch uses DeepSeek Fetch API / Jina Reader → SSRF-safe
//               local fallback. Optional searchFn/fetch injections remain for tests and benchmarks.
//   • Media     OCR API (/v1/tools/ocr) for PDF/Office/image text extraction and ASR API
//               (/v1/tools/asr, auto-segmented via ffmpeg when >8 MiB / >120s / non-PCM WAV).
//   • Structured output via a function tool. The final fallback asks again with only that tool exposed;
//               it does not send tool_choice because V4 thinking mode rejects that parameter.
//
// Client tools Read/Write/Edit share fileops.js. Offline stages never receive web tools.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import OpenAI from 'openai'
import pLimit from 'p-limit'
import { TOOL_SPECS, runFileTool, makeFilePolicy } from './fileops.js'
import { makeWebRuntime } from './web.js'
import {
  MAX_TURNS,
  FILE_TOOL_NAMES,
  WRITE_TOOL_NAMES,
  ONLINE_LABEL,
  maxTokensFor,
  safeProviderToken,
  agentError,
  outputSnapshot,
  parseJSON,
  stripOuterCodeFence,
  normalizePromptParts,
  runOutputValidation,
  makeValidationGuard,
  makeParallel,
  makePipeline,
} from './shared.js'
export { formatSearchResults } from './web.js'

// DeepSeek's OpenAI-compatible endpoint. Fixed — there is no --base-url anymore.
export const DEEPSEEK_BASE_URL = 'https://api.deepseek.com'
export const DEEPSEEK_OCR_ENDPOINT = 'https://api.deepseek.com/v1/tools/ocr'
export const DEEPSEEK_ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr'
export const DEEPSEEK_OCR_MAX_BYTES = 100 * 1024 * 1024
export const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024
export const DEEPSEEK_ASR_MAX_SECONDS = 120
export const DEEPSEEK_OCR_EXT = Object.freeze(new Set([
  '.pdf', '.doc', '.docx', '.ppt', '.pptx',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tiff', '.tif',
]))
export const DEEPSEEK_ASR_EXT = Object.freeze(new Set([
  '.wav', '.ogg', '.mp3', '.m4a', '.flac', '.aac', '.webm',
]))
const VALID_WAV_SAMPLE_RATES = new Set([8000, 16000, 22050, 24000, 32000, 44100, 48000])
const OCR_TIMEOUT_MS = 190_000
const ASR_TIMEOUT_MS = 180_000
const ASR_SEGMENT_SECONDS = 110

// Tier word (core passes 'haiku'/'sonnet'/'opus') → default DeepSeek model id.
// `deepseek-flash` serves DeepSeek-V4.1-Flash-1214 (2026-12-14); legacy aliases are still accepted by the
// API (routed to the same model) and normalized here so routing/logs stay canonical.
// Validated 2026-07-07 on a real 34K-char interview: the old all-deepseek-chat default failed the
// hard gates (compression + a real dropped section); the flash/pro split passed everything.
export const DEEPSEEK_MODELS = Object.freeze({ haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-v4-pro' })
export const DEEPSEEK_LEGACY_MODEL_ALIASES = Object.freeze({
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4-flash-vision-exp': 'deepseek-flash',
})
export const DEEPSEEK_MODEL_IDS = Object.freeze([
  'deepseek-flash', 'deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp',
])

// Per-model faithful-refine budget, in 正文字数 (content chars). A model that silently compresses a long
// transcript into a summary must be auto-split BELOW the length where it starts folding content — the refine
// pipeline chunks any file whose 字数 exceeds this, at speaker-turn boundaries (see splitForRefine). Keyed by
// model id. Evidence from real single-agent refine runs (retention = 成稿字数 ÷ 源正文字数; hard floor 0.55,
// healthy ≈ 0.79–0.83):
//   deepseek-v4-pro — 34,769 字 → 0.827 (healthy); 53,576 字 / 4 speakers, single-shot → 0.552 (scraped the
//     floor, ~2,665 字 folded away). A controlled chunk-size experiment on that same 53.6K file (2026-07-10):
//     3 chunks ≈ 18K → 0.607; 6 chunks ≈ 8.9K via --chunk-size 10000 → 0.729 with only 661 字 lost and no
//     sub-heading fragmentation. 10000 (owner-set, 2026-07-10) locks in the winning size; costs ~+31% output
//     tokens and ~+40% wall-clock vs 3 chunks — retention is the metric this tool exists for.
//   deepseek-flash (formerly deepseek-v4-flash) — thinner evidence: at 34,769 字 it kept only 0.714 and
//     silently dropped a section, so a bigger safety margin → 18000. TUNABLE: raise it as clean-run data accumulates.
export const REFINE_CHAR_BUDGET = { 'deepseek-v4-pro': 10000, 'deepseek-flash': 18000 }

// Source-protection notice: DeepSeek is operated by a PRC company, so the FULL transcript is processed
// server-side under local law (content screening included — screening means the content was read). Shown at
// the CLI start banner and in the web UI. Deliberately always-on; we ship no sensitive-topic keyword list
// (incompleteable, and itself a liability) — the honest statement is that the whole transcript is processed.
export const SOURCE_PROTECTION_NOTE = '信源保护提示：DeepSeek 由中国境内公司运营，转录全文将传输至其服务器处理并受当地法规约束（含内容审查——审查即意味着内容被服务端读取）。涉敏感话题或需保护信源的访谈请慎用。'

const toFn = (s) => ({ type: 'function', function: { name: s.name, description: s.description, parameters: s.parameters } })
const FILE_TOOLS = TOOL_SPECS.map(toFn)
const WEB_SEARCH_TOOL = toFn({ name: 'web_search', description: '联网搜索，返回若干结果（标题 / 网址 / 摘要）。', parameters: { type: 'object', properties: { query: { type: 'string', description: '搜索词' } }, required: ['query'] } })
const WEB_FETCH_TOOL = toFn({ name: 'web_fetch', description: '抓取一个网页 URL，返回正文文本（截断）。', parameters: { type: 'object', properties: { url: { type: 'string', description: '网页 URL' } }, required: ['url'] } })
const WEB_TOOLS = [WEB_SEARCH_TOOL, WEB_FETCH_TOOL]
const structuredTool = (schema) => ({
  type: 'function',
  function: { name: 'structured_output', description: '提交最终结构化结果（符合所需 schema）。完成全部工作后调用一次；不要用普通文字给出最终结果。', parameters: schema },
})

function providerSignalFromResponse(comp, choice) {
  const choices = Array.isArray(comp?.choices) ? comp.choices : []
  return {
    provider: 'deepseek',
    finishReason: safeProviderToken(choice?.finish_reason, 80),
    refusalPresent: choice ? !!choice.message?.refusal : null,
    choiceCount: choices.length,
    httpStatus: null,
    requestId: safeProviderToken(comp?._request_id),
  }
}

function providerSignalFromError(error) {
  const rawStatus = Number(error && (error.status || error.statusCode || error.response?.status))
  return {
    provider: 'deepseek',
    finishReason: null,
    refusalPresent: null,
    choiceCount: null,
    httpStatus: Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null,
    requestId: safeProviderToken(error?.requestID || error?.request_id),
  }
}

function classifyAgentError(error) {
  if (error && error.code && /^[A-Z][A-Z0-9_]+$/.test(error.code) && typeof error.retryable === 'boolean') {
    const typed = { code: error.code, retryable: error.retryable, message: error.message || String(error) }
    if (error.providerSignal) typed.providerSignal = error.providerSignal
    return typed
  }
  const status = Number(error && (error.status || error.statusCode || error.response?.status))
  const code = error && error.code
  const transient = status === 408 || status === 409 || status === 429 || status >= 500
    || ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENETUNREACH'].includes(code)
  const statusText = Number.isInteger(status) && status >= 100 && status <= 599 ? `HTTP ${status}` : null
  const codeText = safeProviderToken(code, 80)
  return {
    code: transient ? 'API_TRANSIENT' : 'AGENT_EXECUTION_ERROR',
    retryable: transient,
    message: `DeepSeek API 调用失败（${statusText || codeText || '原因未明'}）`,
    providerSignal: providerSignalFromError(error),
  }
}

// ---- Cache observability -----------------------------------------------------
// DeepSeek caches the prompt prefix server-side automatically, so there are no request-side knobs to set —
// we only READ how many prompt tokens were served from cache and fold them into cacheRead. DeepSeek reports
// this as usage.prompt_cache_hit_tokens (miss-tokens are just plain input); the OpenAI-style
// prompt_tokens_details.cached_tokens is also handled so the accounting is robust to either dialect.
// Defensive: any missing field → 0, never throws. Pure + exported for unit testing.
export function parseCachedTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0
  const openaiStyle = usage.prompt_tokens_details?.cached_tokens
  const deepseekStyle = usage.prompt_cache_hit_tokens
  return (openaiStyle ?? deepseekStyle ?? 0) || 0
}

// Strip DeepSeek OCR page-by-page layout markup (<｜ref｜>label<｜/ref｜><｜box｜>[[...]]<｜/box｜>)
// while preserving non-label ref text so real headings/content are never dropped.
const OCR_LAYOUT_LABELS = 'text|title|sub_title|image|image_caption|image_footnote|table|table_caption|table_footnote|equation|header|footer|footnote|list_item|page_number|figure|figure_caption'
const OCR_LABEL_BOX_RE = new RegExp(`<｜ref｜>(?:${OCR_LAYOUT_LABELS})<｜\\/ref｜>\\s*<｜(?:box|det)｜>\\s*\\[\\[[\\s\\d.,\\[\\]]+\\]\\]\\s*<｜\\/(?:box|det)｜>\\s*`, 'g')
const OCR_BOX_ONLY_RE = /<｜(?:box|det)｜>\s*\[\[[\s\d.,\[\]]+\]\]\s*<｜\/(?:box|det)｜>/g
const OCR_TAG_ONLY_RE = /<｜\/?(?:ref|box|det|grounding)｜>/g

export function cleanDeepSeekOcrText(raw) {
  return String(raw || '')
    .replace(OCR_LABEL_BOX_RE, '')
    .replace(OCR_BOX_ONLY_RE, '')
    .replace(OCR_TAG_ONLY_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Inspect a RIFF/WAVE header without spawning external tools so short mono 16-bit PCM WAV files can go
// straight to /v1/tools/asr. Returns null for non-WAV or truncated buffers.
export function inspectWavHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 44) return null
  if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') return null
  let offset = 12
  let fmt = null
  let dataBytes = null
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii')
    const size = buf.readUInt32LE(offset + 4)
    const bodyStart = offset + 8
    if (id === 'fmt ' && size >= 16 && bodyStart + 16 <= buf.length) {
      fmt = {
        audioFormat: buf.readUInt16LE(bodyStart),
        channels: buf.readUInt16LE(bodyStart + 2),
        sampleRate: buf.readUInt32LE(bodyStart + 4),
        bitsPerSample: buf.readUInt16LE(bodyStart + 14),
      }
    } else if (id === 'data') {
      dataBytes = size
      break
    }
    offset = bodyStart + size + (size % 2)
  }
  if (!fmt) return null
  const isPcm16 = fmt.audioFormat === 1 && fmt.bitsPerSample === 16
    && VALID_WAV_SAMPLE_RATES.has(fmt.sampleRate)
    && (fmt.channels === 1 || fmt.channels === 2)
  const durationSec = (isPcm16 && dataBytes != null) ? dataBytes / (fmt.sampleRate * fmt.channels * 2) : null
  return { ...fmt, isPcm16, durationSec }
}

async function fetchToolWithTimeout(fetchFn, url, init, timeoutMs) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(new Error(`timeout ${timeoutMs}ms`)), timeoutMs)
  try { return await fetchFn(url, { ...(init || {}), signal: ac.signal }) } finally { clearTimeout(timer) }
}

function defaultSegmentAudioWithFfmpeg(srcPath, outDir, segmentSeconds = ASR_SEGMENT_SECONDS) {
  const pattern = path.join(outDir, 'seg-%04d.wav')
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', srcPath,
    '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-f', 'segment', '-segment_time', String(segmentSeconds),
    '-reset_timestamps', '1',
    pattern,
  ], { stdio: 'pipe', timeout: 300_000 })
  return fs.readdirSync(outDir)
    .filter((name) => /^seg-\d+\.wav$/.test(name))
    .sort()
    .map((name) => path.join(outDir, name))
}

// Tier word / raw id → canonical DeepSeek model id. Unknown tier → v4-pro (the safe, faithful writing model).
export const resolveDeepSeekModel = (m) => {
  const raw = DEEPSEEK_MODELS[m] || m || DEEPSEEK_MODELS.opus
  return DEEPSEEK_LEGACY_MODEL_ALIASES[raw] || raw
}
export const resolveDeepSeekRouting = (stageModels = {}) => Object.fromEntries(
  Object.entries(stageModels).map(([stage, model]) => [stage, resolveDeepSeekModel(model)]),
)

export function makeDeepSeekEngine(opts = {}) {
  const {
    apiKey,
    concurrency = Math.max(2, Math.min(16, (os.cpus().length || 4) - 2)),
    filePolicy,
    onPhase, onLog, onToolEvent, onAgentEvent,
    tavilyApiKey, searchApiKey, deepseekSearchApiKey, readerApiKey,
    searchFn, fetchImpl, localFetchFn, dnsLookup, runFfmpeg,
    searchK = 5, maxSearchRequestsPerJob = 100,
    webRuntime,
  } = opts
  if (!opts.client && !apiKey) throw new Error('makeDeepSeekEngine: 缺少 DEEPSEEK_API_KEY')

  const phase = (title) => (onPhase ? onPhase(title) : process.stderr.write(`\n▸ ${title}\n`))
  const log = (msg) => (onLog ? onLog(msg) : process.stderr.write(`  ${msg}\n`))
  const client = opts.client || new OpenAI({ apiKey, baseURL: DEEPSEEK_BASE_URL, timeout: 600000, maxRetries: 4 })
  const limit = pLimit(concurrency)
  let safeFilePolicy = makeFilePolicy(filePolicy)
  const setFilePolicy = (nextPolicy) => { safeFilePolicy = makeFilePolicy(nextPolicy) }
  const effectiveDeepSeekWebKey = deepseekSearchApiKey !== undefined ? deepseekSearchApiKey : apiKey
  const web = webRuntime || makeWebRuntime({
    tavilyApiKey, searchApiKey, deepseekApiKey: effectiveDeepSeekWebKey, readerApiKey,
    searchFn, fetchImpl, localFetchFn, dnsLookup, searchK, maxSearchRequestsPerJob, onLog: log,
  })
  const toolFetch = fetchImpl || globalThis.fetch
  const segmentAudio = typeof runFfmpeg === 'function' ? runFfmpeg : defaultSegmentAudioWithFfmpeg
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, agents: 0, failed: 0, byModel: {} }
  const mediaStats = { ocrCalls: 0, ocrPages: 0, asrCalls: 0, asrDurationMs: 0, asrBilledSeconds: 0 }
  const failures = []

  async function create(params) {
    const comp = await client.chat.completions.create(params)
    if (comp && comp.usage) {
      // OpenAI-style prompt_tokens INCLUDES cached tokens, so cacheRead is a subset of
      // input reported for observability — we do not subtract it from input.
      const input = comp.usage.prompt_tokens || 0
      const output = comp.usage.completion_tokens || 0
      const cacheRead = parseCachedTokens(comp.usage)
      usage.input += input
      usage.output += output
      usage.cacheRead += cacheRead
      const modelId = params.model || 'unknown'
      const row = usage.byModel[modelId] || { input: 0, output: 0, cacheRead: 0 }
      row.input += input
      row.output += output
      row.cacheRead += cacheRead
      usage.byModel[modelId] = row
    }
    return comp
  }

  const emitToolEvent = (event) => {
    if (!onToolEvent) return
    try { onToolEvent(event) } catch { /* observability must not fail the run */ }
  }
  const emitAgentEvent = (event) => {
    if (!onAgentEvent) return
    try { onAgentEvent(event) } catch { /* observability must not fail the run */ }
  }

  async function execTool(call, label, activeFilePolicy = safeFilePolicy) {
    const name = call.function && call.function.name
    const args = parseJSON(call.function && call.function.arguments) || {}
    if (name === 'web_search') return { ok: true, text: await web.search(args.query || '') }
    if (name === 'web_fetch') return { ok: true, text: await web.fetch(args.url || '') }
    const result = runFileTool(name, args, activeFilePolicy)
    emitToolEvent({ label: label || 'agent', tool: name, ok: !!result.ok, code: result.code || null, path: result.path || (args.file_path ? path.resolve(String(args.file_path)) : null), bytes: result.bytes ?? null })
    return result
  }

  // Last-resort structured output when the model will not call the tool after two nudges. V4 thinking mode
  // rejects explicit tool_choice, so expose only structured_output and ask for it again. Returns parsed args,
  // or null on failure.
  async function forceStructured_(messages, schema, modelId, label) {
    try {
      const comp = await create({
        model: modelId,
        messages: [...messages, { role: 'user', content: '请调用 structured_output 工具提交结果。' }],
        tools: [structuredTool(schema)],
        max_tokens: maxTokensFor(label),
      })
      const choice = comp.choices?.[0]
      const signal = providerSignalFromResponse(comp, choice)
      if (!choice) return { value: null, failure: classifyAgentError(agentError('MODEL_EMPTY_RESPONSE', `${label || 'agent'} 未返回 choice`, true, signal)) }
      if (choice.message?.refusal) return { value: null, failure: classifyAgentError(agentError('MODEL_REFUSAL', `${label || 'agent'} 被模型明确拒绝`, false, signal)) }
      if (choice.finish_reason === 'content_filter') return { value: null, failure: classifyAgentError(agentError('CONTENT_FILTER', `${label || 'agent'} 被内容过滤`, false, signal)) }
      const c = (choice.message?.tool_calls || []).find((x) => x.function?.name === 'structured_output')
      const v = c && parseJSON(c.function.arguments)
      return { value: v || null, signal }
    } catch (e) {
      const failure = classifyAgentError(e)
      log(`⚠ ${label || 'agent'} 结构化兜底失败 [${failure.code}]`)
      return { value: null, failure }
    }
  }

  // ---- Direct Fast-Path 1: Single-turn Structured JSON Completion (no Read/Write file tools) ----
  async function runStructured(promptOrParts, { model, schema, label, maxTokens } = {}) {
    const modelId = resolveDeepSeekModel(model)
    const { system, user } = normalizePromptParts(promptOrParts)
    const messages = []
    if (system) messages.push({ role: 'system', content: system })
    messages.push({
      role: 'user',
      content: `${user}\n\n【提交方式】请调用 structured_output 工具提交结构化结果（或直接输出符合 schema 的纯 JSON 对象）。`,
    })
    let lastSignal = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const comp = await create({
        model: modelId,
        messages,
        tools: [structuredTool(schema)],
        max_tokens: maxTokens || maxTokensFor(label),
      })
      const choice = comp.choices?.[0]
      lastSignal = providerSignalFromResponse(comp, choice)
      if (!choice) throw agentError('MODEL_EMPTY_RESPONSE', `${label || 'agent'} 未返回 choice`, true, lastSignal)
      if (choice.message?.refusal) throw agentError('MODEL_REFUSAL', `${label || 'agent'} 被模型明确拒绝`, false, lastSignal)
      if (choice.finish_reason === 'content_filter') throw agentError('CONTENT_FILTER', `${label || 'agent'} 被内容过滤`, false, lastSignal)
      const so = (choice.message?.tool_calls || []).find((c) => c.function?.name === 'structured_output')
      const parsed = (so && parseJSON(so.function.arguments)) || parseJSON(choice.message?.content)
      if (parsed && typeof parsed === 'object') return parsed
      if (attempt === 0) {
        const asst = { role: 'assistant', content: choice.message?.content ?? '' }
        if (choice.message?.reasoning_content != null) asst.reasoning_content = choice.message.reasoning_content
        messages.push(asst, { role: 'user', content: '请调用 structured_output 工具提交合法 JSON 结构化结果。' })
      }
    }
    throw agentError('STRUCTURED_OUTPUT_MISSING', `${label || 'agent'} 未返回结构化结果`, true, lastSignal)
  }

  // ---- Direct Fast-Path 2: Direct Text Completion (with optional Turn-IR validation self-correction) ----
  async function runComplete(promptOrParts, { model, label, maxTokens, validateText } = {}) {
    const modelId = resolveDeepSeekModel(model)
    const { system, user } = normalizePromptParts(promptOrParts)
    const messages = []
    if (system) messages.push({ role: 'system', content: system })
    messages.push({ role: 'user', content: user })
    let lastSignal = null
    const recordValidationFailure = makeValidationGuard({ getSignal: () => lastSignal })

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      const comp = await create({ model: modelId, messages, max_tokens: maxTokens || maxTokensFor(label) })
      const choice = comp.choices?.[0]
      lastSignal = providerSignalFromResponse(comp, choice)
      if (!choice) throw agentError('MODEL_EMPTY_RESPONSE', `${label || 'agent'} 未返回 choice`, true, lastSignal)
      if (choice.message?.refusal) throw agentError('MODEL_REFUSAL', `${label || 'agent'} 被模型明确拒绝`, false, lastSignal)
      if (choice.finish_reason === 'content_filter') throw agentError('CONTENT_FILTER', `${label || 'agent'} 被内容过滤`, false, lastSignal)
      const text = stripOuterCodeFence(choice.message?.content || '')
      if (!text) throw agentError('MODEL_EMPTY_CONTENT', `${label || 'agent'} 返回空内容`, true, lastSignal)
      if (typeof validateText !== 'function') return text

      let validation
      try {
        validation = await validateText(text)
      } catch (error) {
        validation = {
          ok: false,
          code: (error && error.code) || 'OUTPUT_VALIDATION_FAILED',
          message: (error && error.message) || '输出结构校验异常',
          kind: 'validation',
        }
      }
      if (validation === true || (validation && validation.ok === true)) return text
      const failure = {
        ...(validation && typeof validation === 'object' ? validation : {}),
        ok: false,
        code: (validation && validation.code) || 'OUTPUT_VALIDATION_FAILED',
        message: (validation && validation.message) || '输出未通过结构校验',
        kind: 'validation',
      }
      log(`⚠ ${label || 'agent'} 直通输出校验未过：${failure.code} ${failure.message}`)
      recordValidationFailure(failure)
      const asst = { role: 'assistant', content: choice.message?.content ?? '' }
      if (choice.message?.reasoning_content != null) asst.reasoning_content = choice.message.reasoning_content
      messages.push(asst, {
        role: 'user',
        content: `${failure.code}: ${failure.message}。请修复以上全部结构问题，并直接重新输出完整的修正文本（不要加前言或代码围栏）。`,
      })
    }
    throw agentError('AGENT_TURN_LIMIT', `${label || 'agent'} 达到纠错轮次上限（${MAX_TURNS}）`, false, lastSignal)
  }

  async function runAgent(prompt, {
    model,
    schema,
    label,
    outputPath,
    validateOutput,
    filePolicy: agentFilePolicy,
  } = {}) {
    const modelId = resolveDeepSeekModel(model)
    // A stage may narrow the job-wide allowlist for one agent call. Quality repair uses
    // this as a real write firebreak: the agent can touch its candidate only, never the
    // already-published transcript that is being evaluated.
    const activeFilePolicy = agentFilePolicy ? makeFilePolicy(agentFilePolicy) : safeFilePolicy
    const tools = [...FILE_TOOLS]
    if (ONLINE_LABEL.test(label || '')) tools.push(...WEB_TOOLS)
    if (schema) tools.push(structuredTool(schema))
    const { system, user } = normalizePromptParts(prompt)
    const content = schema
      ? `${user}\n\n【提交方式】完成全部工作后，必须调用 structured_output 工具提交结构化结果；不要用普通文字给出最终结果。`
      : user
    const messages = system ? [{ role: 'system', content: system }, { role: 'user', content }] : [{ role: 'user', content }]
    let nudges = 0
    let unrecoveredWriteFailure = null
    let lastProviderSignal = null
    const beforeOutput = outputSnapshot(outputPath)
    const recordValidationFailure = makeValidationGuard({ getSignal: () => lastProviderSignal })

    const checkDeclaredOutput = () => runOutputValidation(outputPath, beforeOutput, validateOutput)

    const rejectStructuredOutput = (failure, toolCallId) => {
      log(`⚠ ${label || 'agent'} 拒绝 structured_output：${failure.code} ${failure.message}`)
      const instruction = failure.kind === 'validation'
        ? '请按以上全部结构诊断修改同一产物，再重新提交 structured_output。'
        : '请先成功写入声明产物，再重新提交 structured_output。'
      messages.push({ role: 'tool', tool_call_id: toolCallId, content: `${failure.code}: ${failure.message}。${instruction}` })
      recordValidationFailure(failure)
    }

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const comp = await create({ model: modelId, messages, tools, max_tokens: maxTokensFor(label) })
      const choice = comp.choices?.[0]
      lastProviderSignal = providerSignalFromResponse(comp, choice)
      if (!choice) throw agentError('MODEL_EMPTY_RESPONSE', `${label || 'agent'} 未返回 choice`, true, lastProviderSignal)
      const m = choice.message || {}
      if (m.refusal) throw agentError('MODEL_REFUSAL', `${label || 'agent'} 被模型明确拒绝`, false, lastProviderSignal)

      const asst = { role: 'assistant', content: m.content ?? '' }
      // DeepSeek V4 thinking tool turns are a single protocol unit: the next request must replay the model's
      // reasoning_content together with content and tool_calls, otherwise the provider rejects it with HTTP 400.
      if (m.reasoning_content != null) asst.reasoning_content = m.reasoning_content
      const calls = m.tool_calls || []
      if (calls.length) asst.tool_calls = calls
      messages.push(asst)

      const so = calls.find((c) => c.function?.name === 'structured_output')
      const structuredValue = schema && so ? parseJSON(so.function.arguments) : null

      if (calls.length) {
        for (const c of calls) {
          const fname = c.function && c.function.name
          if (fname === 'structured_output') {
            if (!structuredValue) messages.push({ role: 'tool', tool_call_id: c.id, content: 'structured_output 参数解析失败，请重新以合法 JSON 调用。' })
            continue
          }
          const result = await execTool(c, label, activeFilePolicy)
          if (FILE_TOOL_NAMES.has(fname) && !result.ok && WRITE_TOOL_NAMES.has(fname)) unrecoveredWriteFailure = result
          if (FILE_TOOL_NAMES.has(fname) && result.ok && WRITE_TOOL_NAMES.has(fname)) unrecoveredWriteFailure = null
          messages.push({ role: 'tool', tool_call_id: c.id, content: String(result.text) })
        }
        if (structuredValue) {
          const post = await checkDeclaredOutput()
          const failure = post.ok && !outputPath && unrecoveredWriteFailure
            ? { ok: false, code: unrecoveredWriteFailure.code || 'TOOL_WRITE_FAILED', message: unrecoveredWriteFailure.text }
            : post
          if (failure.ok) return structuredValue
          rejectStructuredOutput(failure, so.id)
        }
        continue
      }

      // No tool calls → the model ended its turn.
      if (choice.finish_reason === 'content_filter') throw agentError('CONTENT_FILTER', `${label || 'agent'} 被内容过滤`, false, lastProviderSignal)
      if (!schema) {
        const post = await checkDeclaredOutput()
        if (!post.ok) throw agentError(post.code, post.message, false, lastProviderSignal)
        if (!outputPath && unrecoveredWriteFailure) throw agentError(unrecoveredWriteFailure.code || 'TOOL_WRITE_FAILED', unrecoveredWriteFailure.text, false, lastProviderSignal)
        const text = (m.content || '').trim()
        if (!outputPath && !text) throw agentError('MODEL_EMPTY_CONTENT', `${label || 'agent'} 返回空内容`, true, lastProviderSignal)
        return text
      }
      if (nudges < 2) {
        nudges++
        messages.push({ role: 'user', content: '请现在调用 structured_output 工具提交最终结构化结果（不要用普通文字回复）。' })
        continue
      }
      const forced = await forceStructured_(messages, schema, modelId, label)
      if (!forced.value) {
        if (forced.failure) throw agentError(forced.failure.code, forced.failure.message, forced.failure.retryable, forced.failure.providerSignal || lastProviderSignal)
        throw agentError('STRUCTURED_OUTPUT_MISSING', `${label || 'agent'} 未返回结构化结果`, true, forced.signal || lastProviderSignal)
      }
      const post = await checkDeclaredOutput()
      if (!post.ok) throw agentError(post.code, post.message, false, forced.signal || lastProviderSignal)
      return forced.value
    }
    throw agentError('AGENT_TURN_LIMIT', `${label || 'agent'} 达到工具循环上限（${MAX_TURNS}）`, false, lastProviderSignal)
  }

  function wrapUnit(fn, prompt, agentOpts = {}) {
    return limit(async () => {
      usage.agents++
      const baseEvent = {
        label: agentOpts.label || 'agent', phase: agentOpts.phase || null,
        model: resolveDeepSeekModel(agentOpts.model),
      }
      emitAgentEvent({ ...baseEvent, status: 'started' })
      try {
        const value = await fn(prompt, agentOpts)
        emitAgentEvent({ ...baseEvent, status: 'completed' })
        return value
      } catch (e) {
        usage.failed++
        const failure = { label: agentOpts.label || 'agent', ...classifyAgentError(e) }
        failures.push(failure)
        emitAgentEvent({ ...baseEvent, status: 'failed', code: failure.code, retryable: failure.retryable, providerSignal: failure.providerSignal || null })
        log(`⚠ ${failure.label} 失败 [${failure.code}]：${failure.message}`)
        return null
      }
    })
  }

  // Limiter wraps each agent (leaf unit); nested parallel shares one global cap, no deadlock.
  function agent(prompt, agentOpts = {}) {
    return wrapUnit(runAgent, prompt, agentOpts)
  }

  function structured(prompt, structuredOpts = {}) {
    return wrapUnit(runStructured, prompt, structuredOpts)
  }

  function complete(prompt, completeOpts = {}) {
    return wrapUnit(runComplete, prompt, completeOpts)
  }

  const parallel = makeParallel()
  const pipeline = makePipeline()

  // Faithful-refine budget for the model a refine tier resolves to. Returns { model, budget } when the model
  // declares a budget, else undefined — the pipeline reads it to decide auto-chunking, and undefined means
  // "no cap". Pure lookup, no network.
  function refineBudget(tier) {
    const model = resolveDeepSeekModel(tier)
    const budget = REFINE_CHAR_BUDGET[model]
    return (typeof budget === 'number' && budget > 0) ? { model, budget } : undefined
  }

  // ---- Official Tool APIs: OCR (/v1/tools/ocr) & ASR (/v1/tools/asr) ----
  async function ocrFile(abs, { purpose = 'text_recognition', label = 'ocr' } = {}) {
    if (!apiKey) throw new Error('DeepSeek OCR API 缺少 DEEPSEEK_API_KEY')
    const stat = fs.statSync(abs)
    if (stat.size > DEEPSEEK_OCR_MAX_BYTES) {
      throw new Error(`DeepSeek OCR 不支持超过 100 MiB 的文件：${path.basename(abs)}`)
    }
    const buf = fs.readFileSync(abs)
    const fileName = path.basename(abs)
    const baseEvent = { label: `${label}:${fileName}`, phase: 'Ingest', model: 'deepseek-ocr' }
    emitAgentEvent({ ...baseEvent, status: 'started' })
    try {
      let lastErr
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const form = new FormData()
        form.append('purpose', purpose)
        form.append('file', new Blob([buf]), fileName)
        let res
        try {
          res = await fetchToolWithTimeout(toolFetch, DEEPSEEK_OCR_ENDPOINT, {
            method: 'POST',
            headers: { Authorization: `Bearer ${apiKey}` },
            body: form,
          }, OCR_TIMEOUT_MS)
        } catch (e) {
          lastErr = new Error(`DeepSeek OCR 请求失败（${fileName}）：${e.message}`)
          if (attempt === 0) continue
          throw lastErr
        }
        // OCR streams leading keep-alive newlines before the single JSON payload.
        const rawText = (await res.text()).trim()
        let json = null
        if (rawText) {
          try { json = JSON.parse(rawText) } catch { json = null }
        }
        const errMsg = json && json.error && (json.error.message || String(json.error))
        if (!res.ok) {
          lastErr = new Error(`DeepSeek OCR HTTP ${res.status}（${fileName}）${errMsg ? `：${errMsg}` : ''}`)
          const retryable = res.status === 429 || res.status === 500 || res.status === 503
          if (retryable && attempt === 0) continue
          throw lastErr
        }
        if (!json || typeof json !== 'object') {
          throw new Error(`DeepSeek OCR 返回无法解析的响应（${fileName}）`)
        }
        // Once recognition starts, HTTP status is already 200; failure arrives as `{ error: ... }`.
        if (errMsg) {
          lastErr = new Error(`DeepSeek OCR 识别失败（${fileName}）：${errMsg}`)
          const retryable = /temporarily unavailable|Internal Server Error/i.test(errMsg)
          if (retryable && attempt === 0) continue
          throw lastErr
        }
        const pages = Array.isArray(json.pages) ? [...json.pages].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)) : []
        const pageCount = Number(json.page_count || pages.length || 0)
        mediaStats.ocrCalls += 1
        mediaStats.ocrPages += pageCount
        const truncated = pages.filter((p) => p && p.finish_reason === 'length').map((p) => (p.index ?? 0) + 1)
        if (truncated.length) {
          log(`⚠ DeepSeek OCR：${fileName} 第 ${truncated.join('、')} 页达到输出上限，可能不完整`)
        }
        const text = pages.map((p) => cleanDeepSeekOcrText(p && p.text)).filter(Boolean).join('\n\n')
        emitAgentEvent({ ...baseEvent, status: 'completed' })
        return text
      }
      throw lastErr || new Error(`DeepSeek OCR 失败（${fileName}）`)
    } catch (e) {
      emitAgentEvent({ ...baseEvent, status: 'failed', code: 'OCR_ERROR', retryable: false })
      throw e
    }
  }

  async function asrSingleBuffer(buf, fileName) {
    if (buf.length > DEEPSEEK_ASR_MAX_BYTES) {
      throw new Error(`DeepSeek ASR 单个分片超过 8 MiB 上限：${fileName}`)
    }
    let lastErr
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const form = new FormData()
      form.append('file', new Blob([buf]), fileName)
      let res
      try {
        res = await fetchToolWithTimeout(toolFetch, DEEPSEEK_ASR_ENDPOINT, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}` },
          body: form,
        }, ASR_TIMEOUT_MS)
      } catch (e) {
        lastErr = Object.assign(new Error(`DeepSeek ASR 请求失败（${fileName}）：${e.message}`), { status: 0 })
        if (attempt === 0) continue
        throw lastErr
      }
      let json = null
      try { json = await res.json() } catch { json = null }
      if (!res.ok) {
        const errMsg = json && json.error && (json.error.message || String(json.error))
        lastErr = Object.assign(
          new Error(`DeepSeek ASR HTTP ${res.status}（${fileName}）${errMsg ? `：${errMsg}` : ''}`),
          { status: res.status },
        )
        if ((res.status === 408 || res.status === 429 || res.status === 503 || res.status === 504) && attempt === 0) continue
        throw lastErr
      }
      if (!json || typeof json !== 'object' || typeof json.text !== 'string') {
        throw new Error(`DeepSeek ASR 响应缺少 text 字段（${fileName}）`)
      }
      const durationMs = Number(json.duration_ms || 0)
      mediaStats.asrCalls += 1
      mediaStats.asrDurationMs += durationMs
      mediaStats.asrBilledSeconds += durationMs > 0 ? Math.ceil(durationMs / 1000) : 0
      return json.text.trim()
    }
    throw lastErr || new Error(`DeepSeek ASR 失败（${fileName}）`)
  }

  function asrSegmentError(fileName, reason, cause) {
    const detail = cause && cause.code === 'ENOENT'
      ? '未检测到 ffmpeg'
      : (cause && cause.message ? `ffmpeg 转码分段失败：${cause.message}` : '')
    return Object.assign(new Error(
      `无法用 DeepSeek ASR 转写 ${fileName}（${reason}${detail ? `；${detail}` : ''}）。DeepSeek ASR 原生仅支持 ≤8 MiB 且 ≤120 秒的 16-bit PCM .wav 或 Ogg Opus .ogg；请安装 ffmpeg（例如 brew install ffmpeg）以自动转为单声道 16kHz WAV 并分段，或改用 --provider gemini（原生支持长音频与说话人区分），或先转为 .txt/.md/.srt。`,
    ), { stage: 'ffmpeg' })
  }

  async function asrFile(abs, { label = 'asr' } = {}) {
    if (!apiKey) throw new Error('DeepSeek ASR API 缺少 DEEPSEEK_API_KEY')
    const fileName = path.basename(abs)
    const ext = path.extname(abs).toLowerCase()
    const stat = fs.statSync(abs)
    const baseEvent = { label: `${label}:${fileName}`, phase: 'Ingest', model: 'deepseek-asr' }
    emitAgentEvent({ ...baseEvent, status: 'started' })
    log(`提示：DeepSeek ASR 不含说话人分离与时间码；若为多人访谈需区分发言人，建议先用飞书妙记转写或改用 --provider gemini。`)
    const runSegmented = async (reason) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'latepost-ds-asr-'))
      try {
        let segPaths
        try {
          segPaths = segmentAudio(abs, tmpDir, ASR_SEGMENT_SECONDS)
        } catch (e) {
          throw asrSegmentError(fileName, reason, e)
        }
        if (!Array.isArray(segPaths) || !segPaths.length) {
          throw asrSegmentError(fileName, reason, new Error('未生成任何音频分片'))
        }
        const segLimit = pLimit(Math.min(Math.max(1, concurrency), 8))
        const parts = await Promise.all(segPaths.map((segPath) => segLimit(() => asrSingleBuffer(fs.readFileSync(segPath), path.basename(segPath)))))
        return parts.filter(Boolean).join('\n\n')
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    try {
      let text
      if (ext === '.wav' && stat.size <= DEEPSEEK_ASR_MAX_BYTES) {
        const buf = fs.readFileSync(abs)
        const wav = inspectWavHeader(buf)
        if (wav && wav.isPcm16 && wav.durationSec != null && wav.durationSec <= DEEPSEEK_ASR_MAX_SECONDS) {
          if (wav.channels === 2) {
            try {
              text = await runSegmented('双声道 WAV 需混为单声道以避免丢失右声道')
            } catch (err) {
              if (!err || err.stage !== 'ffmpeg') throw err
              log(`⚠ DeepSeek ASR：未装 ffmpeg，${fileName} 为双声道 WAV，API 仅识别左声道`)
              text = await asrSingleBuffer(buf, fileName)
            }
          } else {
            text = await asrSingleBuffer(buf, fileName)
          }
        } else {
          const reason = !wav || !wav.isPcm16
            ? 'WAV 不是受支持的 16-bit PCM 格式/采样率'
            : `WAV 时长约 ${Math.ceil(wav.durationSec)} 秒，超过 120 秒上限`
          text = await runSegmented(reason)
        }
      } else if (ext === '.ogg' && stat.size <= DEEPSEEK_ASR_MAX_BYTES) {
        const buf = fs.readFileSync(abs)
        try {
          text = await asrSingleBuffer(buf, fileName)
        } catch (e) {
          if (e && (e.status === 400 || e.status === 413)) {
            text = await runSegmented('OGG 可能非 Ogg Opus 编码或超过 120 秒')
          } else {
            throw e
          }
        }
      } else {
        const reason = stat.size > DEEPSEEK_ASR_MAX_BYTES
          ? `文件大小 ${(stat.size / (1024 * 1024)).toFixed(1)} MiB，超过 8 MiB 上限`
          : `格式 ${ext || '(未知)'} 需转换为 16-bit PCM WAV`
        text = await runSegmented(reason)
      }
      emitAgentEvent({ ...baseEvent, status: 'completed' })
      return text
    } catch (e) {
      emitAgentEvent({ ...baseEvent, status: 'failed', code: 'ASR_ERROR', retryable: false })
      throw e
    }
  }

  async function transcribeMedia(filePath, opts = {}) {
    const abs = path.resolve(String(filePath))
    const ext = path.extname(abs).toLowerCase()
    if (DEEPSEEK_OCR_EXT.has(ext)) return limit(() => ocrFile(abs, opts))
    if (DEEPSEEK_ASR_EXT.has(ext)) return asrFile(abs, opts)
    throw new Error(`DeepSeek OCR/ASR 工具 API 不支持的文件格式：${ext || abs}`)
  }

  return {
    provider: 'deepseek',
    hasDeepSeekWeb: Boolean(effectiveDeepSeekWebKey),
    agent, structured, complete, parallel, pipeline, phase, log,
    transcribeMedia,
    usage: () => ({ ...usage, byModel: Object.fromEntries(Object.entries(usage.byModel).map(([k, v]) => [k, { ...v }])) }),
    failures: () => failures.map((f) => ({ ...f })),
    setFilePolicy,
    refineBudget,
    webTelemetry: web.telemetry,
    mediaTelemetry: () => ({ ...mediaStats }),
  }
}
