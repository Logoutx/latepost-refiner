// ===== Per-run log (time / tokens / estimated cost) =====
// Zero dependencies — Node builtins only. Appends one JSON line per run to a local JSONL file so
// duration/usage/cost can be reviewed across runs without re-deriving it from run.json manifests
// scattered across every run's own outputDir.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const DEFAULT_LOG_PATH = path.join(os.homedir(), '.config', 'latepost-refiner', 'runs.jsonl')

// ---------- cost estimation ----------
// Prices are per 1,000,000 tokens, USD.
//   DeepSeek (2026-12): https://api-docs.deepseek.com/quick_start/pricing
//     Off-peak = 50% of peak. Peak = Mon–Fri 01:00–04:00 & 06:00–10:00 UTC (excluding Chinese public holidays).
//     `inMiss`/`inHit`/`out` store the off-peak base; `peak` holds peak-hour rates.
//   Gemini   (2026-12): https://ai.google.dev/gemini-api/docs/pricing
//
// Accounting (CRITICAL): both engines/deepseek.js and engines/gemini.js report usage.input INCLUDING
// cacheRead as a subset — so "fresh" (cache-miss) input = usage.input − usage.cacheRead.
// Gemini output tokens already include thoughtsTokenCount (billed at output rate).
//   cost = fresh × inMiss + cacheRead × inHit + output × out          (all ÷ 1e6)
const DEEPSEEK_FLASH_PRICE = Object.freeze({
  inMiss: 0.15, inHit: 0.003, out: 0.60,
  peak: Object.freeze({ inMiss: 0.30, inHit: 0.006, out: 1.20 }),
})
const DEEPSEEK_PRO_PRICE = Object.freeze({
  inMiss: 0.66, inHit: 0.022, out: 1.98,
  peak: Object.freeze({ inMiss: 1.32, inHit: 0.044, out: 3.96 }),
})

const GEMINI_38_FLASH_PRICE = Object.freeze({
  // $0.75 / $0.075 / $3.75 promotional rate through 2026-12-31; doubles to $1.50 / $0.15 / $7.50 on 2027-01-01.
  inMiss: 1.50, inHit: 0.15, out: 7.50,
  promoUntil: '2027-01-01T00:00:00Z',
  promo: Object.freeze({ inMiss: 0.75, inHit: 0.075, out: 3.75 }),
})

export const PRICES = {
  deepseek: {
    'deepseek-flash': DEEPSEEK_FLASH_PRICE,
    'deepseek-v4-pro': DEEPSEEK_PRO_PRICE,
    // Legacy aliases routed to DeepSeek-V4.1-Flash-1214 and billed at the Flash rate.
    'deepseek-v4-flash': DEEPSEEK_FLASH_PRICE,
    'deepseek-v4-flash-vision-exp': DEEPSEEK_FLASH_PRICE,
    'deepseek-chat': DEEPSEEK_FLASH_PRICE,
  },
  gemini: {
    'gemini-3.5-flash-lite': { inMiss: 0.30, inHit: 0.03, out: 2.50 },
    'gemini-3.6-flash': GEMINI_38_FLASH_PRICE,
    'gemini-3.8-flash': GEMINI_38_FLASH_PRICE,
    // Gemini 4 cache read is 5% (95% discount); starting 2027-01-12 cache writes bill at 1.25× base input.
    'gemini-4-hydrogen': { inMiss: 1.50, inHit: 0.075, out: 7.50, cacheWriteFrom: '2027-01-12T00:00:00Z', cacheWriteMult: 1.25 },
    'gemini-4-neon': { inMiss: 3.00, inHit: 0.15, out: 15.00, cacheWriteFrom: '2027-01-12T00:00:00Z', cacheWriteMult: 1.25 },
    'gemini-4-carbon': { inMiss: 4.00, inHit: 0.20, out: 20.00, cacheWriteFrom: '2027-01-12T00:00:00Z', cacheWriteMult: 1.25 },
    // Dedicated speech-to-text (~$0.0019/min audio in + ~$0.0013/min text out ≈ $0.19/hour).
    'gemini-transcribe-1': { inMiss: 1.25, inHit: 1.25, out: 7.50 },
    // Deprecated 2.5 ids kept for historical runlogs (auto-routed by Google to 3.5-flash-lite / 3.8-flash).
    'gemini-2.5-flash': { inMiss: 0.30, inHit: 0.03, out: 2.50 },
    'gemini-2.5-pro': { inMiss: 1.25, inHit: 0.125, out: 10.00 },
  },
}

export const TOOL_PRICES = Object.freeze({
  deepseekSearchPerRequest: 0.00075, // $0.75 / 1,000 successful searches
  deepseekFetchPerRequest: 0.00075,  // $0.75 / 1,000 successful fetches
  deepseekOcrPerPage: 0.000225,      // $0.225 / 1,000 successful pages
  deepseekAsrPerHourList: 0.116,     // $0.116 / hour list ($0.058 / hour limited-time promo)
  deepseekAsrPerHourPromo: 0.058,
  geminiGroundingOveragePerRequest: 0.014, // 5,000 free/mo shared across Gemini 3+, then $14 / 1,000 (1,500/day cap)
})

// DeepSeek peak hours: Mon–Fri 01:00–04:00 & 06:00–10:00 UTC (09:00–12:00 & 14:00–18:00 UTC+8).
// Note: Chinese public holidays are off-peak on DeepSeek's side; no hardcoded holiday calendar is shipped,
// so a weekday holiday run during those windows uses the peak rate as a conservative upper bound.
export function isDeepSeekPeakHour(at = new Date()) {
  const d = at instanceof Date ? at : new Date(at)
  if (Number.isNaN(d.getTime())) return false
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  const h = d.getUTCHours()
  return (h >= 1 && h < 4) || (h >= 6 && h < 10)
}

const round6 = (n) => Math.round(n * 1e6) / 1e6 // 6dp — sub-cent runs would otherwise show as 0
const round8 = (n) => Math.round(n * 1e8) / 1e8 // Jina can be below $0.000001 on a short page
const round1 = (n) => Math.round(n * 10) / 10

const providerPrice = (provider, modelId, { usePeak = false, atMs = NaN } = {}) => {
  const row = (PRICES[provider] && PRICES[provider][modelId]) || null
  if (!row) return null
  if (usePeak && row.peak) return row.peak
  if (provider === 'gemini' && row.promo && row.promoUntil && Number.isFinite(atMs) && atMs < Date.parse(row.promoUntil)) {
    return row.promo
  }
  return row
}

const cacheWriteCost = (row, cacheWriteTokens, atMs) => {
  if (!cacheWriteTokens || !row || !row.cacheWriteMult || !row.cacheWriteFrom) return 0
  if (!Number.isFinite(atMs) || atMs < Date.parse(row.cacheWriteFrom)) return 0
  return (cacheWriteTokens * row.inMiss * row.cacheWriteMult) / 1e6
}

// provider: 'deepseek' | 'gemini' (only these two have price data — anything else returns null); models:
// tier→model-id map or null; usage: {input, output, cacheRead, cacheWrite, ...};
// opts: { at?: Date|string|number, peak?: boolean } — omitted defaults to deterministic base rate.
// Returns {value, currency:'USD', note} — note is null for an exact per-model computation at base rate, or a
// short string (e.g. 'mixed-tier approximation') — or plain `null` when there is no price data.
export function estimateCost(provider, models, usage, opts = {}) {
  const u = usage || {}
  const input = u.input || 0
  const output = u.output || 0
  const cacheRead = u.cacheRead || 0
  const cacheWrite = u.cacheWrite || 0

  if (provider === 'deepseek' || provider === 'gemini') {
    const atMs = opts.at != null ? (opts.at instanceof Date ? opts.at.getTime() : Date.parse(String(opts.at))) : NaN
    const usePeak = provider === 'deepseek'
      && (typeof opts.peak === 'boolean' ? opts.peak : (opts.at != null ? isDeepSeekPeakHour(opts.at) : false))
    const formatNote = (baseNote) => {
      const parts = []
      if (baseNote) parts.push(baseNote)
      if (usePeak) parts.push('peak rate (Chinese public holidays not excluded)')
      return parts.length ? parts.join('; ') : null
    }
    const byModel = u.byModel && typeof u.byModel === 'object' ? u.byModel : null
    if (byModel && Object.keys(byModel).length) {
      let value = 0
      for (const [modelId, row0] of Object.entries(byModel)) {
        const price = providerPrice(provider, modelId, { usePeak, atMs })
        if (!price) return null
        const row = row0 || {}
        const rowInput = row.input || 0
        const rowCache = row.cacheRead || 0
        const rowWrite = row.cacheWrite || 0
        value += (Math.max(0, rowInput - rowCache) * price.inMiss + rowCache * price.inHit + (row.output || 0) * price.out) / 1e6
        value += cacheWriteCost(price, rowWrite, atMs)
      }
      return { value: round6(value), currency: 'USD', note: formatNote(null) }
    }
    if (!models || typeof models !== 'object') return null
    const ids = [...new Set(Object.values(models).filter(Boolean))]
    if (!ids.length) return null
    const rows = ids.map((id) => [id, providerPrice(provider, id, { usePeak, atMs })])
    if (rows.some(([, row]) => !row)) return null // any tier's model has no price row → decline to guess

    const fresh = Math.max(0, input - cacheRead) // input includes cacheRead as a subset

    if (ids.length === 1) {
      const [, row] = rows[0]
      const value = round6((fresh * row.inMiss + cacheRead * row.inHit + output * row.out) / 1e6 + cacheWriteCost(row, cacheWrite, atMs))
      return { value, currency: 'USD', note: formatNote(null) }
    }

    // Mixed tiers (e.g. flash for mechanical stages, pro/hydrogen for writing): usage is aggregated across the
    // whole run and cannot be split per model. Approximate with the WRITING-stage (opus tier) model's
    // rate for output tokens, and the cheaper of the models actually used for input tokens.
    const writingId = models.opus && providerPrice(provider, models.opus, { usePeak, atMs }) ? models.opus : ids[0]
    const writingRow = providerPrice(provider, writingId, { usePeak, atMs })
    const cheaperRow = rows.map(([, row]) => row).reduce((a, b) => (b.inMiss < a.inMiss ? b : a))
    const value = round6((fresh * cheaperRow.inMiss + cacheRead * cheaperRow.inHit + output * writingRow.out) / 1e6 + cacheWriteCost(cheaperRow, cacheWrite, atMs))
    return { value, currency: 'USD', note: formatNote('mixed-tier approximation') }
  }

  return null // no price data for this provider (anthropic/glm/kimi/openai/router/injected/unknown)
}

// ---------- entry shape ----------
// Pure — builds the JSON-line entry recorded per run. `params` is runJob()'s raw input, `result` is its
// return value (already carries finishedAt/durationMs/usage/audit/outputDir by the time this is called).
// `provider`/`models` describe what actually served the run: `models` is the tier→model-id map used for
// cost estimation (e.g. DEEPSEEK_MODELS) — null when it doesn't apply (e.g. an injected test engine with
// no real provider/model map).
export function buildRunLogEntry({ params = {}, result = {}, provider = null, models = null, webTelemetry = null, groundingTelemetry = null, mediaTelemetry = null, searchProvider = null } = {}) {
  const durationMs = result.durationMs || 0
  const usageSrc = result.usage || {}
  const usage = {
    input: usageSrc.input || 0,
    output: usageSrc.output || 0,
    cacheRead: usageSrc.cacheRead || 0,
    cacheWrite: usageSrc.cacheWrite || 0,
    agents: usageSrc.agents || 0,
    byModel: usageSrc.byModel || {},
  }
  const audit = result.audit
  const auditStatus = !audit ? 'unavailable' : (audit.status === 'fail' ? 'fail' : 'ok')

  const priceAt = result.startedAt || result.finishedAt || null
  const estCost = estimateCost(provider, models, usage, priceAt ? { at: priceAt } : {})
  const searchBilled = (webTelemetry && webTelemetry.searchBilled) || 0
  const effectiveSearchProvider = (
    searchProvider === 'tavily'
    || searchProvider === 'serper'
    || searchProvider === 'deepseek-search'
    || searchProvider === 'google-grounding'
  ) ? searchProvider : null
  const searchRate = effectiveSearchProvider === 'tavily'
    ? 0.008
    : effectiveSearchProvider === 'serper'
      ? 0.001
      : effectiveSearchProvider === 'deepseek-search'
        ? TOOL_PRICES.deepseekSearchPerRequest
        : 0
  const searchNote = effectiveSearchProvider === 'tavily'
    ? 'Tavily Basic list price: $0.008 / search'
    : effectiveSearchProvider === 'serper'
      ? 'Serper list price: $1 / 1,000 searches'
      : effectiveSearchProvider === 'deepseek-search'
        ? 'DeepSeek Search API: $0.75 / 1,000 successful searches'
        : effectiveSearchProvider === 'google-grounding'
          ? `Gemini built-in Google Search Grounding (${(groundingTelemetry && groundingTelemetry.webSearchQueries) || 0} queries; 5,000 free/mo shared, then $14 / 1,000)`
          : 'No search provider configured'
  const searchEstCost = { value: round6(searchBilled * searchRate), currency: 'USD', note: searchNote }
  const readerTokens = (webTelemetry && webTelemetry.fetchJinaTokens) || 0
  const readerMissing = (webTelemetry && webTelemetry.fetchJinaUsageMissing) || 0
  const deepseekFetchBilled = (webTelemetry && webTelemetry.fetchDeepSeekSuccess) || 0
  const jinaCost = readerTokens * 0.05 / 1e6
  const deepseekFetchCost = deepseekFetchBilled * TOOL_PRICES.deepseekFetchPerRequest
  const readerNoteParts = []
  if (deepseekFetchBilled > 0) {
    readerNoteParts.push(`DeepSeek Fetch API: $0.75 / 1,000 successful fetches (${deepseekFetchBilled} billed)`)
  }
  if (deepseekFetchBilled === 0 || readerTokens > 0 || readerMissing > 0) {
    readerNoteParts.push(`Jina Reader estimate: $50 / 1B tokens${readerMissing ? `; ${readerMissing} response(s) missing x-usage-tokens` : ''}`)
  }
  const readerEstCost = {
    value: round8(jinaCost + deepseekFetchCost),
    currency: 'USD',
    note: readerNoteParts.join(' + '),
  }
  const ocrPages = (mediaTelemetry && mediaTelemetry.ocrPages) || 0
  const asrBilledSeconds = (mediaTelemetry && mediaTelemetry.asrBilledSeconds) || 0
  const hasMediaCost = ocrPages > 0 || asrBilledSeconds > 0
  const mediaNoteParts = []
  if (ocrPages > 0) mediaNoteParts.push(`OCR ${ocrPages} page(s) @ $0.225 / 1,000`)
  if (asrBilledSeconds > 0) mediaNoteParts.push(`ASR ${asrBilledSeconds}s @ $0.116/h list (promo $0.058/h)`)
  const mediaCostValue = ocrPages * TOOL_PRICES.deepseekOcrPerPage + (asrBilledSeconds * TOOL_PRICES.deepseekAsrPerHourList) / 3600
  const mediaEstCost = hasMediaCost ? { value: round8(mediaCostValue), currency: 'USD', note: mediaNoteParts.join('; ') } : null
  const totalEstCost = estCost
    ? { value: round8(estCost.value + searchEstCost.value + readerEstCost.value + (mediaEstCost ? mediaEstCost.value : 0)), currency: 'USD', note: estCost.note }
    : (((searchBilled && effectiveSearchProvider) || readerTokens || deepseekFetchBilled || hasMediaCost) ? {
        value: round8(searchEstCost.value + readerEstCost.value + (mediaEstCost ? mediaEstCost.value : 0)), currency: 'USD', note: null,
      } : null)

  return {
    finishedAt: result.finishedAt || new Date().toISOString(),
    topic: params.topic || 'untitled',
    engine: 'universal',
    provider,
    models,
    scope: params.scope || ['refine'],
    files: (params.files || []).length,
    durationMs,
    durationMin: round1(durationMs / 60000),
    usage,
    estCost,
    searchProvider: effectiveSearchProvider,
    searchEstCost,
    readerEstCost,
    ...(mediaEstCost ? { mediaEstCost } : {}),
    totalEstCost,
    webTelemetry: webTelemetry || null,
    ...(mediaTelemetry && hasMediaCost ? { mediaTelemetry } : {}),
    auditStatus,
    outputDir: result.outputDir || params.outputDir || null,
  }
}

// ---------- persistence ----------
// Appends ONE JSON line to the run log. Never throws — a logging failure must never fail a run; on any
// error this returns {ok:false, error} and the caller (universal/jobs.js) logs a one-line warning via its
// own notice() channel instead of letting an exception propagate.
export function appendRunLog(entry, { logPath } = {}) {
  const resolvedPath = logPath || DEFAULT_LOG_PATH
  try {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true })
    fs.appendFileSync(resolvedPath, `${JSON.stringify(entry)}\n`, 'utf8')
    const content = fs.readFileSync(resolvedPath, 'utf8')
    const lineCount = content.split('\n').filter(Boolean).length
    return { ok: true, path: resolvedPath, lineCount }
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) }
  }
}
