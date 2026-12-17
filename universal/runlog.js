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
//   DeepSeek (2026-07): https://api-docs.deepseek.com/quick_start/pricing
//   Gemini   (2026-12): https://ai.google.dev/gemini-api/docs/pricing
//
// Accounting (CRITICAL): both engines/deepseek.js and engines/gemini.js report usage.input INCLUDING
// cacheRead as a subset — so "fresh" (cache-miss) input = usage.input − usage.cacheRead.
// Gemini output tokens already include thoughtsTokenCount (billed at output rate).
//   cost = fresh × inMiss + cacheRead × inHit + output × out          (all ÷ 1e6)
export const PRICES = {
  deepseek: {
    'deepseek-v4-flash': { inMiss: 0.14, inHit: 0.0028, out: 0.28 },
    'deepseek-v4-pro': { inMiss: 0.435, inHit: 0.003625, out: 0.87 },
    // Legacy default model id (deprecated 2026-07-24); same price as v4-flash.
    'deepseek-chat': { inMiss: 0.14, inHit: 0.0028, out: 0.28 },
  },
  gemini: {
    'gemini-3.5-flash-lite': { inMiss: 0.30, inHit: 0.03, out: 2.50 },
    'gemini-3.6-flash': { inMiss: 0.75, inHit: 0.075, out: 3.75 },
    'gemini-3.8-flash': { inMiss: 0.75, inHit: 0.075, out: 3.75 },
    'gemini-4-hydrogen': { inMiss: 1.50, inHit: 0.15, out: 7.50 },
    'gemini-4-neon': { inMiss: 3.00, inHit: 0.30, out: 15.00 },
    'gemini-4-carbon': { inMiss: 4.00, inHit: 0.40, out: 20.00 },
    'gemini-2.5-flash': { inMiss: 0.30, inHit: 0.03, out: 2.50 },
    'gemini-2.5-pro': { inMiss: 1.25, inHit: 0.125, out: 10.00 },
  },
}

const round6 = (n) => Math.round(n * 1e6) / 1e6 // 6dp — sub-cent runs would otherwise show as 0
const round8 = (n) => Math.round(n * 1e8) / 1e8 // Jina can be below $0.000001 on a short page
const round1 = (n) => Math.round(n * 10) / 10

const providerPrice = (provider, modelId) => (PRICES[provider] && PRICES[provider][modelId]) || null

// provider: 'deepseek' | 'gemini' (only these two have price data — anything else returns null); models:
// tier→model-id map or null; usage: {input, output, cacheRead, cacheWrite, ...}.
// Returns {value, currency:'USD', note} — note is null for an exact per-model computation, or a short
// string (e.g. 'mixed-tier approximation') when the number is a documented approximation — or returns
// plain `null` when there is no price data at all for this provider/model.
export function estimateCost(provider, models, usage) {
  const u = usage || {}
  const input = u.input || 0
  const output = u.output || 0
  const cacheRead = u.cacheRead || 0

  if (provider === 'deepseek' || provider === 'gemini') {
    const byModel = u.byModel && typeof u.byModel === 'object' ? u.byModel : null
    if (byModel && Object.keys(byModel).length) {
      let value = 0
      for (const [modelId, row0] of Object.entries(byModel)) {
        const price = providerPrice(provider, modelId)
        if (!price) return null
        const row = row0 || {}
        const rowInput = row.input || 0
        const rowCache = row.cacheRead || 0
        value += (Math.max(0, rowInput - rowCache) * price.inMiss + rowCache * price.inHit + (row.output || 0) * price.out) / 1e6
      }
      return { value: round6(value), currency: 'USD', note: null }
    }
    if (!models || typeof models !== 'object') return null
    const ids = [...new Set(Object.values(models).filter(Boolean))]
    if (!ids.length) return null
    const rows = ids.map((id) => [id, providerPrice(provider, id)])
    if (rows.some(([, row]) => !row)) return null // any tier's model has no price row → decline to guess

    const fresh = Math.max(0, input - cacheRead) // input includes cacheRead as a subset

    if (ids.length === 1) {
      const [, row] = rows[0]
      const value = round6((fresh * row.inMiss + cacheRead * row.inHit + output * row.out) / 1e6)
      return { value, currency: 'USD', note: null }
    }

    // Mixed tiers (e.g. flash for mechanical stages, pro/hydrogen for writing): usage is aggregated across the
    // whole run and cannot be split per model. Approximate with the WRITING-stage (opus tier) model's
    // rate for output tokens, and the cheaper of the models actually used for input tokens.
    const writingId = models.opus && providerPrice(provider, models.opus) ? models.opus : ids[0]
    const writingRow = providerPrice(provider, writingId)
    const cheaperRow = rows.map(([, row]) => row).reduce((a, b) => (b.inMiss < a.inMiss ? b : a))
    const value = round6((fresh * cheaperRow.inMiss + cacheRead * cheaperRow.inHit + output * writingRow.out) / 1e6)
    return { value, currency: 'USD', note: 'mixed-tier approximation' }
  }

  return null // no price data for this provider (anthropic/glm/kimi/openai/router/injected/unknown)
}

// ---------- entry shape ----------
// Pure — builds the JSON-line entry recorded per run. `params` is runJob()'s raw input, `result` is its
// return value (already carries finishedAt/durationMs/usage/audit/outputDir by the time this is called).
// `provider`/`models` describe what actually served the run: `models` is the tier→model-id map used for
// cost estimation (e.g. DEEPSEEK_MODELS) — null when it doesn't apply (e.g. an injected test engine with
// no real provider/model map).
export function buildRunLogEntry({ params = {}, result = {}, provider = null, models = null, webTelemetry = null, groundingTelemetry = null, searchProvider = null } = {}) {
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

  const estCost = estimateCost(provider, models, usage)
  const searchBilled = (webTelemetry && webTelemetry.searchBilled) || 0
  const effectiveSearchProvider = (searchProvider === 'tavily' || searchProvider === 'serper' || searchProvider === 'google-grounding')
    ? searchProvider
    : null
  const searchRate = effectiveSearchProvider === 'tavily' ? 0.008 : effectiveSearchProvider === 'serper' ? 0.001 : 0
  const searchNote = effectiveSearchProvider === 'tavily'
    ? 'Tavily Basic list price: $0.008 / search'
    : effectiveSearchProvider === 'serper'
      ? 'Serper list price: $1 / 1,000 searches'
      : effectiveSearchProvider === 'google-grounding'
        ? `Gemini built-in Google Search Grounding (${(groundingTelemetry && groundingTelemetry.webSearchQueries) || 0} queries)`
        : 'No search provider configured'
  const searchEstCost = { value: round6(searchBilled * searchRate), currency: 'USD', note: searchNote }
  const readerTokens = (webTelemetry && webTelemetry.fetchJinaTokens) || 0
  const readerMissing = (webTelemetry && webTelemetry.fetchJinaUsageMissing) || 0
  const readerEstCost = {
    value: round8(readerTokens * 0.05 / 1e6),
    currency: 'USD',
    note: `Jina Reader estimate: $50 / 1B tokens${readerMissing ? `; ${readerMissing} response(s) missing x-usage-tokens` : ''}`,
  }
  const totalEstCost = estCost
    ? { value: round8(estCost.value + searchEstCost.value + readerEstCost.value), currency: 'USD', note: estCost.note }
    : (((searchBilled && effectiveSearchProvider) || readerTokens) ? {
        value: round8(searchEstCost.value + readerEstCost.value), currency: 'USD', note: null,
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
    totalEstCost,
    webTelemetry: webTelemetry || null,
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
