// ===== Gemini engine (Universal build) =====
// Satisfies core's engine interface + direct fast-path primitives (structured/complete) + native
// multimodal media ingestion (PDF/audio) against Google's official @google/genai SDK.
//
// Key capabilities leveraged for Gemini 3/4:
//   • Native Google Search Grounding + URL Context on online stages (verify / timeline) —
//     no Tavily/Serper/Jina key required.
//   • Native JSON Schema Structured Outputs (responseMimeType + responseJsonSchema) for single-turn
//     Scout / Dedup / Metadata / Verify fast-path.
//   • systemInstruction separation to maximize automatic 95% implicit context caching on Gemini 4.
//   • Raw candidate.content replay in multi-turn tool loops to preserve thoughtSignature (required by Gemini 3/4).
//   • thinkingLevel calibration per stage (LOW mechanical, MEDIUM verify/dedup, HIGH refine/deliverables).
//   • Dedicated `gemini-transcribe-1` (Interactions API v1beta) for audio transcription (up to 8h, 8-speaker
//     diarization ≤15m with automatic fallback, word timestamps, custom vocabulary) + native PDF/Office extraction.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GoogleGenAI } from '@google/genai'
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

export const GEMINI_TRANSCRIBE_MODEL = 'gemini-transcribe-1'

// Avoids the 2027-01-01 price inversion where gemini-3.8-flash doubles to $1.50/$7.50 (2× higher cache-read
// cost than gemini-4-hydrogen). `balanced` uses gemini-4-hydrogen across tiers with thinkingLevel calibration;
// `flagship` upgrades writing tiers to gemini-4-neon; `lite` keeps gemini-3.5-flash-lite ONLY for haiku
// (never refine) and uses gemini-4-hydrogen for judgment tiers.
export const GEMINI_PROFILES = Object.freeze({
  balanced: Object.freeze({ haiku: 'gemini-4-hydrogen', sonnet: 'gemini-4-hydrogen', opus: 'gemini-4-hydrogen' }),
  flagship: Object.freeze({ haiku: 'gemini-4-hydrogen', sonnet: 'gemini-4-hydrogen', opus: 'gemini-4-neon' }),
  lite: Object.freeze({ haiku: 'gemini-3.5-flash-lite', sonnet: 'gemini-4-hydrogen', opus: 'gemini-4-hydrogen' }),
})

export const GEMINI_MODELS = GEMINI_PROFILES.balanced

export const GEMINI_MODEL_IDS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-transcribe-1',
  'gemini-2.5-flash',
  'gemini-2.5-pro',
])

// Per-model faithful-refine character budgets (in 正文字数). Gemini 3/4 models have 1M context and strong
// long-decode faithfulness, so larger balanced chunks reduce seam boundaries and token multiplication while
// remaining well inside faithful decode range. Tunable via --chunk-size or empirical eval calibration.
export const GEMINI_REFINE_CHAR_BUDGET = Object.freeze({
  'gemini-4-carbon': 28000,
  'gemini-4-neon': 24000,
  'gemini-4-hydrogen': 24000,
  'gemini-3.8-flash': 18000,
  'gemini-3.6-flash': 16000,
  'gemini-3.5-flash-lite': 14000,
  'gemini-2.5-pro': 20000,
  'gemini-2.5-flash': 14000,
})

export const GEMINI_SOURCE_PROTECTION_NOTE = '信源保护提示：Gemini API 由 Google（美国）运营。绑定计费的 Paid Tier 承诺不将输入用于模型训练，且不受中国境内内容审查静默删段约束；Google AI Studio 免费档（Free Tier）数据可能被用于改进产品，涉敏感话题或需保护信源的访谈请务必使用 Paid Tier 密钥。'

export const GEMINI_MEDIA_MIME = Object.freeze({
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.webm': 'audio/webm',
})

const CJK_OR_FULLWIDTH_RE = /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/

export function formatTranscribeOffset(offset) {
  if (offset == null) return ''
  const m = String(offset).trim().match(/^(\d+(?:\.\d+)?)s?$/i)
  if (!m) return ''
  const totalSec = Math.max(0, Math.floor(Number(m[1])))
  const h = Math.floor(totalSec / 3600)
  const min = Math.floor((totalSec % 3600) / 60)
  const sec = totalSec % 60
  const pad = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${pad(h)}:${pad(min)}:${pad(sec)}` : `${pad(min)}:${pad(sec)}`
}

function joinTranscriptTokens(tokens) {
  let out = ''
  for (const raw of tokens) {
    const tok = String(raw || '').trim()
    if (!tok) continue
    if (!out) { out = tok; continue }
    const prev = out[out.length - 1]
    const next = tok[0]
    const needsSpace = !CJK_OR_FULLWIDTH_RE.test(prev) && !CJK_OR_FULLWIDTH_RE.test(next) && !/^[,.;:!?)]/.test(next)
    out += needsSpace ? ` ${tok}` : tok
  }
  return out.trim()
}

// Convert a Gemini Transcribe 1 Interactions API response (word_info annotations with spk:N + start_offset,
// or plain output_text when diarization is disabled) into LatePost-Refiner's `说话人 N MM:SS` transcript format.
export function formatTranscribeInteraction(response) {
  const words = []
  const steps = Array.isArray(response?.steps) ? response.steps : []
  for (const step of steps) {
    for (const content of Array.isArray(step?.content) ? step.content : []) {
      for (const ann of Array.isArray(content?.annotations) ? content.annotations : []) {
        if (ann && ann.type === 'word_info') words.push(ann)
      }
    }
  }
  if (!words.length && Array.isArray(response?.outputs)) {
    for (const item of response.outputs) {
      for (const ann of Array.isArray(item?.annotations) ? item.annotations : []) {
        if (ann && ann.type === 'word_info') words.push(ann)
      }
    }
  }
  const hasSpeakers = words.some((w) => w && typeof w.speaker === 'string' && w.speaker.trim())
  if (hasSpeakers) {
    const speakerIds = new Map()
    const labelFor = (raw) => {
      const key = String(raw || '').trim()
      if (!speakerIds.has(key)) {
        const m = key.match(/(\d+)$/)
        const num = m ? (Number(m[1]) + 1) : (speakerIds.size + 1)
        speakerIds.set(key, `说话人 ${num}`)
      }
      return speakerIds.get(key)
    }
    const turns = []
    for (const w of words) {
      const spk = (w.speaker && String(w.speaker).trim()) || (turns.length ? turns[turns.length - 1].speakerKey : 'spk:0')
      const last = turns[turns.length - 1]
      if (!last || last.speakerKey !== spk) {
        turns.push({ speakerKey: spk, label: labelFor(spk), start: formatTranscribeOffset(w.start_offset), tokens: [w.text] })
      } else {
        if (!last.start && w.start_offset) last.start = formatTranscribeOffset(w.start_offset)
        last.tokens.push(w.text)
      }
    }
    const formatted = turns
      .map((t) => {
        const body = joinTranscriptTokens(t.tokens)
        if (!body) return ''
        return `${t.label}${t.start ? ` ${t.start}` : ''}\n${body}`
      })
      .filter(Boolean)
      .join('\n\n')
    if (formatted) return formatted
  }
  const fallbackText = String(response?.output_text || '').trim()
  if (fallbackText) return fallbackText
  if (words.length) return joinTranscriptTokens(words.map((w) => w.text))
  return ''
}

// Extract up to 1,000 domain terms (topic, quoted/delimited terms, Latin/mixed identifiers) for Transcribe 1.
export function extractCustomVocabulary({ topic = '', background = '', customVocabulary = [] } = {}) {
  const seen = new Set()
  const add = (term) => {
    const clean = String(term || '').trim()
    if (!clean || clean.length < 2 || clean.length > 64 || seen.has(clean)) return
    if (seen.size < 1000) seen.add(clean)
  }
  for (const t of Array.isArray(customVocabulary) ? customVocabulary : []) add(t)
  if (topic && topic !== 'untitled') add(topic)
  const bg = String(background || '')
  for (const m of bg.matchAll(/[「『“"《]([^」』”"》]{2,32})[」』”"》]/g)) add(m[1])
  for (const m of bg.matchAll(/\b[A-Za-z][A-Za-z0-9._+-]{1,31}\b/g)) add(m[0])
  return [...seen]
}

const INLINE_MEDIA_LIMIT_BYTES = 18 * 1024 * 1024
const SAFETY_FINISH_REASONS = new Set(['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'])

const toGeminiFn = (s) => ({
  name: s.name,
  description: s.description,
  parametersJsonSchema: s.parameters,
})

const FILE_FN_DECLARATIONS = TOOL_SPECS.map(toGeminiFn)
const WEB_SEARCH_FN = toGeminiFn({
  name: 'web_search',
  description: '联网搜索，返回若干结果（标题 / 网址 / 摘要）。',
  parameters: { type: 'object', properties: { query: { type: 'string', description: '搜索词' } }, required: ['query'] },
})
const WEB_FETCH_FN = toGeminiFn({
  name: 'web_fetch',
  description: '抓取一个网页 URL，返回正文文本（截断）。',
  parameters: { type: 'object', properties: { url: { type: 'string', description: '网页 URL' } }, required: ['url'] },
})
const structuredFn = (schema) => ({
  name: 'structured_output',
  description: '提交最终结构化结果（符合所需 schema）。完成全部工作后调用一次；不要用普通文字给出最终结果。',
  parametersJsonSchema: schema,
})

export function resolveGeminiModel(model, profile = 'balanced') {
  const map = GEMINI_PROFILES[profile] || GEMINI_MODELS
  return map[model] || model || map.opus
}

export function resolveGeminiRouting(stageModels = {}, profile = 'balanced') {
  return Object.fromEntries(
    Object.entries(stageModels).map(([stage, model]) => [stage, resolveGeminiModel(model, profile)]),
  )
}

export function parseGeminiCachedTokens(usageMetadata) {
  if (!usageMetadata || typeof usageMetadata !== 'object') return 0
  return Number(usageMetadata.cachedContentTokenCount ?? usageMetadata.cached_content_token_count ?? 0) || 0
}

// Map effort / stage label to Gemini 3/4 ThinkingLevel. Gemini 2.5 models use thinkingBudget rather than
// thinkingLevel, so skip thinkingLevel for 2.5 ids.
export function thinkingLevelFor(label = '', effort = null, modelId = '') {
  if (/^gemini-2\./i.test(String(modelId || ''))) return null
  const norm = typeof effort === 'string' ? effort.trim().toUpperCase() : ''
  if (['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'].includes(norm)) return norm
  const l = String(label || '').toLowerCase()
  if (/^(scout|stitch|metadata|prior-glossary|audit|annotate|anchors)/.test(l)) return 'LOW'
  if (/^(verify|dedup)/.test(l)) return 'MEDIUM'
  if (/^(refine|repair|logic|summary|timeline|speaker-adjudicate|transcribe)/.test(l)) return 'HIGH'
  return 'MEDIUM'
}

function providerSignalFromResponse(res, candidate) {
  const candidates = Array.isArray(res?.candidates) ? res.candidates : []
  const finishReason = safeProviderToken(candidate?.finishReason, 80)
  const blockReason = safeProviderToken(res?.promptFeedback?.blockReason, 80)
  const safetyBlocked = Boolean(blockReason || (finishReason && SAFETY_FINISH_REASONS.has(finishReason)))
  return {
    provider: 'gemini',
    finishReason,
    blockReason,
    refusalPresent: safetyBlocked,
    choiceCount: candidates.length,
    httpStatus: null,
    requestId: safeProviderToken(res?.responseId || res?.id),
  }
}

function providerSignalFromError(error) {
  const rawStatus = Number(error && (error.status || error.statusCode || error.code || error.response?.status))
  return {
    provider: 'gemini',
    finishReason: null,
    blockReason: null,
    refusalPresent: null,
    choiceCount: null,
    httpStatus: Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : null,
    requestId: safeProviderToken(error?.requestId || error?.request_id),
  }
}

function classifyGeminiError(error) {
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
    message: `Gemini API 调用失败（${statusText || codeText || (error && error.message) || '原因未明'}）`,
    providerSignal: providerSignalFromError(error),
  }
}

function extractCandidateText(res, candidate) {
  if (candidate && candidate.content && Array.isArray(candidate.content.parts)) {
    const joined = candidate.content.parts
      .filter((p) => p && typeof p.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('')
    if (joined) return joined
  }
  if (typeof res?.text === 'string') return res.text
  return ''
}

function extractFunctionCalls(res, candidate) {
  if (candidate && candidate.content && Array.isArray(candidate.content.parts)) {
    const calls = candidate.content.parts
      .filter((p) => p && p.functionCall && p.functionCall.name)
      .map((p, idx) => ({
        id: p.functionCall.id || `fc_${idx + 1}`,
        name: p.functionCall.name,
        args: (p.functionCall.args && typeof p.functionCall.args === 'object') ? p.functionCall.args : {},
      }))
    if (calls.length) return calls
  }
  if (Array.isArray(res?.functionCalls) && res.functionCalls.length) {
    return res.functionCalls.map((fc, idx) => ({
      id: fc.id || `fc_${idx + 1}`,
      name: fc.name,
      args: (fc.args && typeof fc.args === 'object') ? fc.args : {},
    }))
  }
  return []
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function makeGeminiEngine(opts = {}) {
  const {
    apiKey,
    profile = 'balanced',
    useNativeSearch = !opts.searchFn,
    concurrency = Math.max(2, Math.min(16, (os.cpus().length || 4) - 2)),
    filePolicy,
    onPhase, onLog, onToolEvent, onAgentEvent,
    tavilyApiKey, searchApiKey, readerApiKey,
    searchFn, fetchImpl, localFetchFn, dnsLookup,
    searchK = 5, maxSearchRequestsPerJob = 100,
    webRuntime,
    maxRetries = 3,
    retryBaseMs = 400,
  } = opts
  if (!opts.client && !apiKey) throw new Error('makeGeminiEngine: 缺少 GEMINI_API_KEY')

  const phase = (title) => (onPhase ? onPhase(title) : process.stderr.write(`\n▸ ${title}\n`))
  const log = (msg) => (onLog ? onLog(msg) : process.stderr.write(`  ${msg}\n`))
  const client = opts.client || new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } })
  const limit = pLimit(concurrency)
  let safeFilePolicy = makeFilePolicy(filePolicy)
  const setFilePolicy = (nextPolicy) => { safeFilePolicy = makeFilePolicy(nextPolicy) }
  const web = webRuntime || makeWebRuntime({
    tavilyApiKey, searchApiKey, readerApiKey, searchFn, fetchImpl, localFetchFn, dnsLookup,
    searchK, maxSearchRequestsPerJob, onLog: log,
  })
  const usage = { input: 0, output: 0, thoughts: 0, cacheRead: 0, cacheWrite: 0, agents: 0, failed: 0, byModel: {} }
  const grounding = { groundingCalls: 0, webSearchQueries: 0, groundedChunks: 0, urls: new Set() }
  const failures = []

  function recordUsage(modelId, res) {
    const u = res && res.usageMetadata
    if (u) {
      const prompt = Number(u.promptTokenCount || 0)
      const toolPrompt = Number(u.toolUsePromptTokenCount || 0)
      const input = prompt + toolPrompt
      const candidates = Number(u.candidatesTokenCount ?? u.responseTokenCount ?? 0)
      const thoughts = Number(u.thoughtsTokenCount || 0)
      const output = candidates + thoughts
      const cacheRead = parseGeminiCachedTokens(u)
      usage.input += input
      usage.output += output
      usage.thoughts += thoughts
      usage.cacheRead += cacheRead
      const key = modelId || 'unknown'
      const row = usage.byModel[key] || { input: 0, output: 0, thoughts: 0, cacheRead: 0 }
      row.input += input
      row.output += output
      row.thoughts += thoughts
      row.cacheRead += cacheRead
      usage.byModel[key] = row
    }
    const gm = res?.candidates?.[0]?.groundingMetadata
    if (gm) {
      const queries = Array.isArray(gm.webSearchQueries) ? gm.webSearchQueries : []
      const chunks = Array.isArray(gm.groundingChunks) ? gm.groundingChunks : []
      if (queries.length || chunks.length) {
        grounding.groundingCalls += 1
        grounding.webSearchQueries += queries.length
        grounding.groundedChunks += chunks.length
        for (const ch of chunks) {
          const uri = ch?.web?.uri || ch?.retrievedContext?.uri
          if (typeof uri === 'string' && uri.trim()) grounding.urls.add(uri.trim())
        }
      }
    }
  }

  async function generate(params) {
    let lastError
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const res = await client.models.generateContent(params)
        recordUsage(params.model, res)
        return res
      } catch (error) {
        lastError = error
        const classified = classifyGeminiError(error)
        if (!classified.retryable || attempt >= maxRetries) throw error
        await wait(retryBaseMs * (2 ** attempt))
      }
    }
    throw lastError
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
    const name = call.name
    const args = call.args || {}
    if (name === 'web_search') return { ok: true, text: await web.search(args.query || '') }
    if (name === 'web_fetch') return { ok: true, text: await web.fetch(args.url || '') }
    const result = runFileTool(name, args, activeFilePolicy)
    emitToolEvent({
      label: label || 'agent',
      tool: name,
      ok: !!result.ok,
      code: result.code || null,
      path: result.path || (args.file_path ? path.resolve(String(args.file_path)) : null),
      bytes: result.bytes ?? null,
    })
    return result
  }

  function buildConfig({ system, tools, maxOutputTokens, label, effort, modelId, responseSchema }) {
    const config = { maxOutputTokens: maxOutputTokens || maxTokensFor(label) }
    if (system) config.systemInstruction = system
    if (tools && tools.length) config.tools = tools
    const level = thinkingLevelFor(label, effort, modelId)
    if (level) config.thinkingConfig = { thinkingLevel: level }
    if (responseSchema) {
      config.responseMimeType = 'application/json'
      config.responseJsonSchema = responseSchema
    }
    return config
  }

  function checkCandidateBlock(res, candidate, label) {
    const signal = providerSignalFromResponse(res, candidate)
    if (signal.blockReason) {
      throw agentError('CONTENT_FILTER', `${label || 'agent'} 被安全策略拦截（${signal.blockReason}）`, false, signal)
    }
    if (!candidate) {
      throw agentError('MODEL_EMPTY_RESPONSE', `${label || 'agent'} 未返回 candidate`, true, signal)
    }
    if (signal.finishReason && SAFETY_FINISH_REASONS.has(signal.finishReason)) {
      throw agentError('CONTENT_FILTER', `${label || 'agent'} 被安全过滤中止（${signal.finishReason}）`, false, signal)
    }
    return signal
  }

  // ---- Direct Fast-Path 1: Single-turn Native Structured JSON Completion ----
  // Avoids Read/Write/structured_output tool round-trips for Scout, Dedup, Metadata, and native-grounded Verify.
  async function runStructured(promptOrParts, {
    model,
    schema,
    label,
    effort,
    online = false,
    maxTokens,
  } = {}) {
    const modelId = resolveGeminiModel(model, profile)
    const { system, user } = normalizePromptParts(promptOrParts)
    const tools = []
    if (online && useNativeSearch) {
      tools.push({ googleSearch: {} }, { urlContext: {} })
    }
    const config = buildConfig({
      system,
      tools,
      maxOutputTokens: maxTokens || maxTokensFor(label),
      label,
      effort,
      modelId,
      responseSchema: schema,
    })
    const contents = [{ role: 'user', parts: [{ text: user }] }]
    let lastSignal = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await generate({ model: modelId, contents, config })
      const candidate = res?.candidates?.[0]
      lastSignal = checkCandidateBlock(res, candidate, label)
      const rawText = extractCandidateText(res, candidate)
      const parsed = parseJSON(rawText)
      if (parsed && typeof parsed === 'object') return parsed
      if (attempt === 0) {
        if (candidate?.content) contents.push(candidate.content)
        contents.push({ role: 'user', parts: [{ text: '上一次回复不是合法 JSON。请严格按 schema 只输出一个合法 JSON 对象，不要附加解释。' }] })
      }
    }
    throw agentError('STRUCTURED_OUTPUT_MISSING', `${label || 'agent'} 未返回可解析的结构化 JSON`, true, lastSignal)
  }

  // ---- Direct Fast-Path 2: Direct Text Completion (with optional Turn-IR validation self-correction) ----
  async function runComplete(promptOrParts, {
    model,
    label,
    effort,
    maxTokens,
    validateText,
  } = {}) {
    const modelId = resolveGeminiModel(model, profile)
    const { system, user } = normalizePromptParts(promptOrParts)
    const config = buildConfig({
      system,
      maxOutputTokens: maxTokens || maxTokensFor(label),
      label,
      effort,
      modelId,
    })
    const contents = [{ role: 'user', parts: [{ text: user }] }]
    let lastSignal = null
    const recordValidationFailure = makeValidationGuard({ getSignal: () => lastSignal })

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      const res = await generate({ model: modelId, contents, config })
      const candidate = res?.candidates?.[0]
      lastSignal = checkCandidateBlock(res, candidate, label)
      const text = stripOuterCodeFence(extractCandidateText(res, candidate))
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
      if (candidate?.content) contents.push(candidate.content)
      contents.push({
        role: 'user',
        parts: [{ text: `${failure.code}: ${failure.message}。请修复以上全部结构问题，并直接重新输出完整的修正文本（不要加前言或代码围栏）。` }],
      })
    }
    throw agentError('AGENT_TURN_LIMIT', `${label || 'agent'} 达到纠错轮次上限（${MAX_TURNS}）`, false, lastSignal)
  }

  // ---- Multi-turn Agent Loop (Read/Write/Edit/Concat + Native Search / Web Tools + structured_output) ----
  async function runAgent(promptOrParts, {
    model,
    schema,
    label,
    effort,
    outputPath,
    validateOutput,
    filePolicy: agentFilePolicy,
  } = {}) {
    const modelId = resolveGeminiModel(model, profile)
    const { system, user } = normalizePromptParts(promptOrParts)
    const activeFilePolicy = agentFilePolicy ? makeFilePolicy(agentFilePolicy) : safeFilePolicy
    const isOnline = ONLINE_LABEL.test(label || '')

    const fnDeclarations = [...FILE_FN_DECLARATIONS]
    if (isOnline && !useNativeSearch) fnDeclarations.push(WEB_SEARCH_FN, WEB_FETCH_FN)
    if (schema) fnDeclarations.push(structuredFn(schema))

    const tools = [{ functionDeclarations: fnDeclarations }]
    if (isOnline && useNativeSearch) {
      tools.push({ googleSearch: {} }, { urlContext: {} })
    }

    const userText = schema
      ? `${user}\n\n【提交方式】完成全部工作后，必须调用 structured_output 工具提交结构化结果；不要用普通文字给出最终结果。`
      : user
    const contents = [{ role: 'user', parts: [{ text: userText }] }]
    const config = buildConfig({ system, tools, label, effort, modelId })

    let nudges = 0
    let unrecoveredWriteFailure = null
    let lastProviderSignal = null
    const beforeOutput = outputSnapshot(outputPath)
    const recordValidationFailure = makeValidationGuard({ getSignal: () => lastProviderSignal })

    for (let turn = 0; turn < MAX_TURNS; turn += 1) {
      const res = await generate({ model: modelId, contents, config })
      const candidate = res?.candidates?.[0]
      lastProviderSignal = checkCandidateBlock(res, candidate, label)

      // Replay the exact raw model content (preserving thought parts & thoughtSignature for Gemini 3/4).
      if (candidate.content) contents.push(candidate.content)
      const calls = extractFunctionCalls(res, candidate)
      const so = calls.find((c) => c.name === 'structured_output')
      const structuredValue = schema && so && so.args && typeof so.args === 'object' ? so.args : null

      if (calls.length) {
        const responseParts = []
        let deferredStructuredRejection = null
        for (const call of calls) {
          if (call.name === 'structured_output') {
            if (!structuredValue) {
              responseParts.push({
                functionResponse: {
                  ...(call.id ? { id: call.id } : {}),
                  name: 'structured_output',
                  response: { error: 'structured_output 参数无效，请重新以合法 JSON 对象调用。' },
                },
              })
            }
            continue
          }
          const result = await execTool(call, label, activeFilePolicy)
          if (FILE_TOOL_NAMES.has(call.name) && !result.ok && WRITE_TOOL_NAMES.has(call.name)) unrecoveredWriteFailure = result
          if (FILE_TOOL_NAMES.has(call.name) && result.ok && WRITE_TOOL_NAMES.has(call.name)) unrecoveredWriteFailure = null
          responseParts.push({
            functionResponse: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              response: result.ok ? { output: String(result.text) } : { error: String(result.text), code: result.code || 'TOOL_ERROR' },
            },
          })
        }
        if (structuredValue) {
          const post = await runOutputValidation(outputPath, beforeOutput, validateOutput)
          const failure = post.ok && !outputPath && unrecoveredWriteFailure
            ? { ok: false, code: unrecoveredWriteFailure.code || 'TOOL_WRITE_FAILED', message: unrecoveredWriteFailure.text, kind: 'postcondition' }
            : post
          if (failure.ok) return structuredValue
          log(`⚠ ${label || 'agent'} 拒绝 structured_output：${failure.code} ${failure.message}`)
          const instruction = failure.kind === 'validation'
            ? '请按以上全部结构诊断修改同一产物，再重新提交 structured_output。'
            : '请先成功写入声明产物，再重新提交 structured_output。'
          responseParts.push({
            functionResponse: {
              ...(so.id ? { id: so.id } : {}),
              name: 'structured_output',
              response: { error: `${failure.code}: ${failure.message}。${instruction}` },
            },
          })
          deferredStructuredRejection = failure
        }
        if (responseParts.length) contents.push({ role: 'user', parts: responseParts })
        if (deferredStructuredRejection) recordValidationFailure(deferredStructuredRejection)
        continue
      }

      // No function calls — model finished its turn.
      const text = extractCandidateText(res, candidate).trim()
      if (!schema) {
        const post = await runOutputValidation(outputPath, beforeOutput, validateOutput)
        if (!post.ok) throw agentError(post.code, post.message, false, lastProviderSignal)
        if (!outputPath && unrecoveredWriteFailure) {
          throw agentError(unrecoveredWriteFailure.code || 'TOOL_WRITE_FAILED', unrecoveredWriteFailure.text, false, lastProviderSignal)
        }
        if (!outputPath && !text) throw agentError('MODEL_EMPTY_CONTENT', `${label || 'agent'} 返回空内容`, true, lastProviderSignal)
        return text
      }
      // If the model replied with raw JSON matching the schema directly instead of calling structured_output,
      // accept it after postcondition check so we save a round-trip.
      const inlineJson = parseJSON(text)
      if (inlineJson && typeof inlineJson === 'object' && !Array.isArray(inlineJson)) {
        const post = await runOutputValidation(outputPath, beforeOutput, validateOutput)
        if (post.ok && (outputPath || !unrecoveredWriteFailure)) return inlineJson
      }
      if (nudges < 2) {
        nudges += 1
        contents.push({ role: 'user', parts: [{ text: '请现在调用 structured_output 工具提交最终结构化结果（不要用普通文字回复）。' }] })
        continue
      }
      // Final fallback: force native JSON schema mode with no other tools
      const forced = await generate({
        model: modelId,
        contents: [...contents, { role: 'user', parts: [{ text: '请严格按 schema 直接输出最终 JSON 对象。' }] }],
        config: buildConfig({ system, label, effort, modelId, responseSchema: schema }),
      })
      const forcedCand = forced?.candidates?.[0]
      const forcedSignal = checkCandidateBlock(forced, forcedCand, label)
      const forcedValue = parseJSON(extractCandidateText(forced, forcedCand))
      if (!forcedValue || typeof forcedValue !== 'object') {
        throw agentError('STRUCTURED_OUTPUT_MISSING', `${label || 'agent'} 未返回结构化结果`, true, forcedSignal)
      }
      const post = await runOutputValidation(outputPath, beforeOutput, validateOutput)
      if (!post.ok) throw agentError(post.code, post.message, false, forcedSignal)
      return forcedValue
    }
    throw agentError('AGENT_TURN_LIMIT', `${label || 'agent'} 达到工具循环上限（${MAX_TURNS}）`, false, lastProviderSignal)
  }

  function recordInteractionUsage(modelId, res) {
    const u = res && (res.usage || res.usageMetadata)
    if (!u || typeof u !== 'object') return
    const input = Number(u.total_input_tokens ?? u.input_tokens ?? u.promptTokenCount ?? 0)
    const output = Number(u.total_output_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? 0)
    const cacheRead = Number(u.total_cached_tokens ?? u.cached_tokens ?? u.cachedContentTokenCount ?? 0)
    if (!input && !output) return
    usage.input += input
    usage.output += output
    usage.cacheRead += cacheRead
    const key = modelId || GEMINI_TRANSCRIBE_MODEL
    const row = usage.byModel[key] || { input: 0, output: 0, thoughts: 0, cacheRead: 0 }
    row.input += input
    row.output += output
    row.cacheRead += cacheRead
    usage.byModel[key] = row
  }

  // ---- Native Multimodal Document & Audio Ingestion ----
  async function transcribeMedia(filePath, {
    mimeType,
    model = 'haiku',
    topic = '',
    background = '',
    customVocabulary = [],
    useTranscribeApi = true,
    label = 'transcribe',
  } = {}) {
    return limit(async () => {
      const abs = path.resolve(String(filePath))
      const ext = path.extname(abs).toLowerCase()
      const resolvedMime = mimeType || GEMINI_MEDIA_MIME[ext]
      if (!resolvedMime) throw new Error(`Gemini 多模态不支持的文件格式：${ext || abs}`)
      const isAudio = resolvedMime.startsWith('audio/')
      const canUseTranscribe = isAudio && useTranscribeApi !== false && Boolean(client.interactions && typeof client.interactions.create === 'function')
      const modelId = canUseTranscribe ? GEMINI_TRANSCRIBE_MODEL : resolveGeminiModel(model, profile)
      const stat = fs.statSync(abs)
      let uploadedFile = null
      let mediaPart

      const baseEvent = { label: `${label}:${path.basename(abs)}`, phase: 'Ingest', model: modelId }
      usage.agents += 1
      emitAgentEvent({ ...baseEvent, status: 'started' })
      try {
        if (canUseTranscribe) {
          let audioInput
          if (client.files && typeof client.files.upload === 'function') {
            uploadedFile = await client.files.upload({ file: abs, config: { mimeType: resolvedMime } })
            let fileState = uploadedFile
            for (let i = 0; i < 60 && fileState?.state === 'PROCESSING'; i += 1) {
              await wait(1000)
              if (typeof client.files.get === 'function') fileState = await client.files.get({ name: fileState.name })
            }
            if (fileState?.state === 'FAILED') throw new Error(`Gemini Files API 处理失败：${path.basename(abs)}`)
            audioInput = { type: 'audio', uri: fileState.uri, mime_type: fileState.mimeType || resolvedMime }
          } else if (stat.size <= INLINE_MEDIA_LIMIT_BYTES) {
            audioInput = { type: 'audio', data: fs.readFileSync(abs).toString('base64'), mime_type: resolvedMime }
          } else {
            throw new Error(`文件 ${path.basename(abs)} 超过 18MB 且当前 client 不支持 Files API 上传`)
          }
          const vocab = extractCustomVocabulary({ topic, background, customVocabulary })
          const callTranscribe = async (withDiarization) => {
            const transcription_config = {
              mode: withDiarization
                ? { type: 'verbatim', diarization_mode: 'speaker', timestamp_granularities: ['word'] }
                : { type: 'verbatim', timestamp_granularities: ['word'] },
              ...(vocab.length ? { custom_vocabulary: vocab } : {}),
            }
            return await client.interactions.create({
              model: GEMINI_TRANSCRIBE_MODEL,
              input: [audioInput],
              generation_config: { transcription_config },
            })
          }
          let res
          try {
            res = await callTranscribe(true)
          } catch (err) {
            const msg = String((err && err.message) || err || '')
            if (/diariz|15\s*min|duration|too\s+long|exceed/i.test(msg)) {
              log(`⚠ Gemini Transcribe 1：${path.basename(abs)} 超过 15 分钟说话人分离上限，自动关闭说话人分离重跑（支持最长 8 小时逐字转写）`)
              res = await callTranscribe(false)
            } else {
              throw err
            }
          }
          recordInteractionUsage(GEMINI_TRANSCRIBE_MODEL, res)
          const text = stripOuterCodeFence(formatTranscribeInteraction(res))
          if (!text) throw agentError('MODEL_EMPTY_CONTENT', `${baseEvent.label} 返回空转写文本`, true)
          emitAgentEvent({ ...baseEvent, status: 'completed' })
          return text
        }

        if (stat.size <= INLINE_MEDIA_LIMIT_BYTES) {
          mediaPart = { inlineData: { mimeType: resolvedMime, data: fs.readFileSync(abs).toString('base64') } }
        } else {
          if (!client.files || typeof client.files.upload !== 'function') {
            throw new Error(`文件 ${path.basename(abs)} 超过 18MB 且当前 client 不支持 Files API 上传`)
          }
          uploadedFile = await client.files.upload({ file: abs, config: { mimeType: resolvedMime } })
          let fileState = uploadedFile
          for (let i = 0; i < 60 && fileState?.state === 'PROCESSING'; i += 1) {
            await wait(1000)
            if (typeof client.files.get === 'function') fileState = await client.files.get({ name: fileState.name })
          }
          if (fileState?.state === 'FAILED') throw new Error(`Gemini Files API 处理失败：${path.basename(abs)}`)
          mediaPart = { fileData: { fileUri: fileState.uri, mimeType: fileState.mimeType || resolvedMime } }
        }

        const promptText = isAudio
          ? `你是高精度访谈音频逐字转写员。请将这段音频**完整逐字转写**为中文（英文专词保留原文），供后续精校流水线使用。
要求（务必严格）：
1. **绝对不要摘要、不要改写、不要省略任何细节、数字、举例或闲聊**——把所有听到的内容逐句转写出来。
2. 准确区分不同说话人，每轮发言用 \`说话人 1 MM:SS\` / \`说话人 2 MM:SS\`（若音频中明确自报姓名可直接写姓名 + 时间码）作为行首，换行写该轮发言正文。
3. 听不清或拿不准的人名/公司名/术语保留发音并在其后标 \`（音）\`，绝不臆造。
4. 直接输出转写文本本身，不要前言或总结。${topic ? `\n采访主题：${topic}` : ''}${background ? `\n采访背景：${background}` : ''}`
          : `请将这份文档的全部正文内容**逐字忠实提取**为纯 Markdown 文本，供后续精校流水线使用。
要求：
1. 保留原有发言人标签、时间码、段落边界、全部数字与事实细节，绝不摘要或删节。
2. 忽略页眉、页脚、纯页码等版式噪音。
3. 直接输出提取后的正文文本，不要前言、解释或代码围栏。`

        const res = await generate({
          model: modelId,
          contents: [{ role: 'user', parts: [mediaPart, { text: promptText }] }],
          config: buildConfig({ maxOutputTokens: 64000, label: 'transcribe', effort: 'medium', modelId }),
        })
        const candidate = res?.candidates?.[0]
        checkCandidateBlock(res, candidate, baseEvent.label)
        const text = stripOuterCodeFence(extractCandidateText(res, candidate))
        if (!text) throw agentError('MODEL_EMPTY_CONTENT', `${baseEvent.label} 返回空转写文本`, true)
        emitAgentEvent({ ...baseEvent, status: 'completed' })
        return text
      } catch (error) {
        usage.failed += 1
        const failure = { label: baseEvent.label, ...classifyGeminiError(error) }
        failures.push(failure)
        emitAgentEvent({ ...baseEvent, status: 'failed', code: failure.code, retryable: failure.retryable, providerSignal: failure.providerSignal || null })
        throw error
      } finally {
        if (uploadedFile && uploadedFile.name && client.files && typeof client.files.delete === 'function') {
          try { await client.files.delete({ name: uploadedFile.name }) } catch { /* best-effort remote cleanup */ }
        }
      }
    })
  }

  function wrapUnit(fn, promptOrParts, unitOpts = {}) {
    return limit(async () => {
      usage.agents += 1
      const baseEvent = {
        label: unitOpts.label || 'agent',
        phase: unitOpts.phase || null,
        model: resolveGeminiModel(unitOpts.model, profile),
      }
      emitAgentEvent({ ...baseEvent, status: 'started' })
      try {
        const value = await fn(promptOrParts, unitOpts)
        emitAgentEvent({ ...baseEvent, status: 'completed' })
        return value
      } catch (e) {
        usage.failed += 1
        const failure = { label: unitOpts.label || 'agent', ...classifyGeminiError(e) }
        failures.push(failure)
        emitAgentEvent({
          ...baseEvent,
          status: 'failed',
          code: failure.code,
          retryable: failure.retryable,
          providerSignal: failure.providerSignal || null,
        })
        log(`⚠ ${failure.label} 失败 [${failure.code}]：${failure.message}`)
        return null
      }
    })
  }

  function agent(promptOrParts, agentOpts = {}) {
    return wrapUnit(runAgent, promptOrParts, agentOpts)
  }

  function structured(promptOrParts, structuredOpts = {}) {
    return wrapUnit(runStructured, promptOrParts, structuredOpts)
  }

  function complete(promptOrParts, completeOpts = {}) {
    return wrapUnit(runComplete, promptOrParts, completeOpts)
  }

  function refineBudget(tier) {
    const model = resolveGeminiModel(tier, profile)
    const budget = GEMINI_REFINE_CHAR_BUDGET[model]
    return (typeof budget === 'number' && budget > 0) ? { model, budget } : undefined
  }

  return {
    provider: 'gemini',
    profile,
    nativeSearch: useNativeSearch,
    agent,
    structured,
    complete,
    transcribeMedia,
    parallel: makeParallel(),
    pipeline: makePipeline(),
    phase,
    log,
    usage: () => ({
      ...usage,
      byModel: Object.fromEntries(Object.entries(usage.byModel).map(([k, v]) => [k, { ...v }])),
    }),
    failures: () => failures.map((f) => ({ ...f })),
    setFilePolicy,
    refineBudget,
    webTelemetry: web.telemetry,
    groundingTelemetry: () => ({
      groundingCalls: grounding.groundingCalls,
      webSearchQueries: grounding.webSearchQueries,
      groundedChunks: grounding.groundedChunks,
      uniqueUrls: grounding.urls.size,
      urls: [...grounding.urls].slice(0, 100),
    }),
  }
}
