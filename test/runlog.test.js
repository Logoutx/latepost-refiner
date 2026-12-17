import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildRunLogEntry, estimateCost, appendRunLog, isDeepSeekPeakHour } from '../universal/runlog.js'
import { runJob } from '../universal/jobs.js'

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'transcriber-runlog-'))
}

// ---------- buildRunLogEntry ----------

test('buildRunLogEntry: shape from a fake result (all fields, worked-example cost)', () => {
  const params = {
    topic: '虚构示例项目',
    scope: ['refine', 'summary'],
    files: [{ path: '/in/a.md' }, { path: '/in/b.md' }],
  }
  const result = {
    finishedAt: '2026-07-08T10:00:00.000Z',
    durationMs: 732000, // 12.2 min exactly
    usage: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, agents: 9, failed: 0 },
    audit: { status: 'ok', files: [] },
    outputDir: '/out/虚构示例项目',
  }
  // Real production shape (DEEPSEEK_MODELS): haiku/sonnet on flash, opus on pro — a mixed-tier map.
  const models = { haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-v4-pro' }

  const entry = buildRunLogEntry({ params, result, provider: 'deepseek', models })

  assert.equal(entry.finishedAt, '2026-07-08T10:00:00.000Z')
  assert.equal(entry.topic, '虚构示例项目')
  assert.equal(entry.engine, 'universal')
  assert.equal(entry.provider, 'deepseek')
  assert.deepEqual(entry.models, models)
  assert.deepEqual(entry.scope, ['refine', 'summary'])
  assert.equal(entry.files, 2)
  assert.equal(entry.durationMs, 732000)
  assert.equal(entry.durationMin, 12.2)
  // usage is re-shaped to exactly these 6 fields — engine's `failed` counter is not part of the log entry
  assert.deepEqual(entry.usage, { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, agents: 9, byModel: {} })
  // 2026-07-08T10:00Z is off-peak boundary; fresh = 800; flash input (0.15/0.003), pro output (1.98):
  // (800*0.15 + 200*0.003 + 500*1.98) / 1e6 = (120 + 0.6 + 990) / 1e6 = 0.001111
  assert.deepEqual(entry.estCost, { value: 0.001111, currency: 'USD', note: 'mixed-tier approximation' })
  assert.equal(entry.searchProvider, null)
  assert.deepEqual(entry.searchEstCost, { value: 0, currency: 'USD', note: 'No search provider configured' })
  assert.deepEqual(entry.readerEstCost, { value: 0, currency: 'USD', note: 'Jina Reader estimate: $50 / 1B tokens' })
  assert.deepEqual(entry.totalEstCost, { value: 0.001111, currency: 'USD', note: 'mixed-tier approximation' })
  assert.equal(entry.auditStatus, 'ok')
  assert.equal(entry.outputDir, '/out/虚构示例项目')
})

test('buildRunLogEntry separates DeepSeek, Tavily, and Jina estimated costs', () => {
  const models = { haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-v4-pro' }
  const result = { usage: { input: 1000, output: 500 }, durationMs: 1 }
  const webTelemetry = { searchBilled: 7, fetchJinaTokens: 608025, fetchJinaUsageMissing: 0 }
  const entry = buildRunLogEntry({ params: {}, result, provider: 'deepseek', models, webTelemetry, searchProvider: 'tavily' })
  assert.equal(entry.estCost.value, 0.00114)
  assert.equal(entry.searchProvider, 'tavily')
  assert.deepEqual(entry.searchEstCost, { value: 0.056, currency: 'USD', note: 'Tavily Basic list price: $0.008 / search' })
  assert.deepEqual(entry.readerEstCost, { value: 0.03040125, currency: 'USD', note: 'Jina Reader estimate: $50 / 1B tokens' })
  assert.equal(entry.totalEstCost.value, 0.08754125)
  assert.deepEqual(entry.webTelemetry, webTelemetry)

  const serper = buildRunLogEntry({ result: {}, webTelemetry: { searchBilled: 7 }, searchProvider: 'serper' })
  assert.deepEqual(serper.searchEstCost, { value: 0.007, currency: 'USD', note: 'Serper list price: $1 / 1,000 searches' })

  const dsTools = buildRunLogEntry({
    result: {},
    webTelemetry: { searchBilled: 10, fetchDeepSeekSuccess: 4, fetchJinaTokens: 0, fetchJinaUsageMissing: 0 },
    mediaTelemetry: { ocrCalls: 1, ocrPages: 10, asrCalls: 2, asrDurationMs: 180000, asrBilledSeconds: 180 },
    searchProvider: 'deepseek-search',
  })
  assert.equal(dsTools.searchProvider, 'deepseek-search')
  assert.deepEqual(dsTools.searchEstCost, { value: 0.0075, currency: 'USD', note: 'DeepSeek Search API: $0.75 / 1,000 successful searches' })
  assert.equal(dsTools.readerEstCost.value, 0.003)
  assert.match(dsTools.readerEstCost.note, /DeepSeek Fetch API/)
  assert.equal(dsTools.mediaEstCost.value, 0.00805)
  assert.equal(dsTools.totalEstCost.value, 0.01855)
})

test('buildRunLogEntry: auditStatus is "unavailable" when result.audit is absent, "fail" when audit failed', () => {
  const base = { params: { topic: 'T', files: [] }, provider: 'deepseek', models: null }
  assert.equal(buildRunLogEntry({ ...base, result: {} }).auditStatus, 'unavailable')
  assert.equal(buildRunLogEntry({ ...base, result: { audit: { status: 'fail' } } }).auditStatus, 'fail')
  assert.equal(buildRunLogEntry({ ...base, result: { audit: { status: 'ok' } } }).auditStatus, 'ok')
})

test('buildRunLogEntry: defaults topic to "untitled" and scope to ["refine"] when params is sparse', () => {
  const entry = buildRunLogEntry({ params: {}, result: {}, provider: 'deepseek', models: null })
  assert.equal(entry.topic, 'untitled')
  assert.deepEqual(entry.scope, ['refine'])
  assert.equal(entry.files, 0)
  assert.equal(entry.estCost, null, 'deepseek with no models map → no price data')
})

// ---------- estimateCost ----------

test('estimateCost: DeepSeek flash+pro mixed tiers — input-includes-cacheRead subtraction, worked example', () => {
  // models mirrors DEEPSEEK_MODELS: mechanical tiers on flash, writing (opus) tier on pro.
  const models = { haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-v4-pro' }
  const usage = { input: 100000, output: 20000, cacheRead: 40000, cacheWrite: 0 }
  // usage.input (100000) INCLUDES cacheRead (40000) as a subset → fresh = 60000.
  // off-peak: flash (inMiss 0.15, inHit 0.003); pro (out 1.98).
  // cost = (60000*0.15 + 40000*0.003 + 20000*1.98) / 1e6 = (9000 + 120 + 39600) / 1e6 = 0.04872
  const cost = estimateCost('deepseek', models, usage)
  assert.deepEqual(cost, { value: 0.04872, currency: 'USD', note: 'mixed-tier approximation' })
})

test('estimateCost: DeepSeek single model (no mixing) computes exactly, no approximation note', () => {
  const models = { haiku: 'deepseek-flash', sonnet: 'deepseek-flash', opus: 'deepseek-flash' }
  const usage = { input: 10000, output: 3000, cacheRead: 2000, cacheWrite: 0 }
  // fresh = 8000; cost = (8000*0.15 + 2000*0.003 + 3000*0.60) / 1e6 = 0.003006
  const cost = estimateCost('deepseek', models, usage)
  assert.deepEqual(cost, { value: 0.003006, currency: 'USD', note: null })
})

test('estimateCost uses API-reported per-model token buckets and peak/off-peak UTC windows', () => {
  assert.equal(isDeepSeekPeakHour('2026-12-17T02:00:00.000Z'), true, 'Thu 02:00 UTC is peak')
  assert.equal(isDeepSeekPeakHour('2026-12-17T04:00:00.000Z'), false, 'Thu 04:00 UTC is off-peak')
  assert.equal(isDeepSeekPeakHour('2026-12-17T08:30:00.000Z'), true, 'Thu 08:30 UTC is peak')
  assert.equal(isDeepSeekPeakHour('2026-12-17T10:00:00.000Z'), false, 'Thu 10:00 UTC is off-peak')
  assert.equal(isDeepSeekPeakHour('2026-12-19T02:00:00.000Z'), false, 'Saturday is always off-peak')

  const usage = {
    input: 15000, output: 5000, cacheRead: 3000,
    byModel: {
      'deepseek-flash': { input: 10000, output: 2000, cacheRead: 2000 },
      'deepseek-v4-pro': { input: 5000, output: 3000, cacheRead: 1000 },
    },
  }
  const offPeak = estimateCost('deepseek', { refine: 'deepseek-v4-pro' }, usage, { at: '2026-12-17T15:00:00.000Z' })
  // flash=(8000*.15+2000*.003+2000*.60)=2406, pro=(4000*.66+1000*.022+3000*1.98)=8602 → 0.011008
  assert.deepEqual(offPeak, { value: 0.011008, currency: 'USD', note: null })

  const peak = estimateCost('deepseek', { refine: 'deepseek-v4-pro' }, usage, { at: '2026-12-17T02:00:00.000Z' })
  assert.deepEqual(peak, { value: 0.022016, currency: 'USD', note: 'peak rate (Chinese public holidays not excluded)' })
})

test('estimateCost: legacy flash aliases price the same as deepseek-flash', () => {
  const usage = { input: 10000, output: 3000, cacheRead: 2000, cacheWrite: 0 }
  const flash = estimateCost('deepseek', { haiku: 'deepseek-flash' }, usage)
  const v4Flash = estimateCost('deepseek', { haiku: 'deepseek-v4-flash' }, usage)
  const vision = estimateCost('deepseek', { haiku: 'deepseek-v4-flash-vision-exp' }, usage)
  const chat = estimateCost('deepseek', { haiku: 'deepseek-chat' }, usage)
  assert.deepEqual(v4Flash, flash)
  assert.deepEqual(vision, flash)
  assert.deepEqual(chat, flash)
})

test('estimateCost: unknown provider → null (anthropic pricing was removed with the multi-provider registry)', () => {
  const usage = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }
  assert.equal(estimateCost('anthropic', null, usage), null, 'anthropic has no price data anymore — only deepseek does')
  assert.equal(estimateCost('glm', { haiku: 'glm-4.7-flash', sonnet: 'glm-4.7-flashx', opus: 'glm-5.2' }, usage), null)
  assert.equal(estimateCost('openai', { haiku: 'gpt-5.4-mini', sonnet: 'gpt-5.4-mini', opus: 'gpt-5.5' }, usage), null)
  assert.equal(estimateCost('router', null, usage), null)
  assert.equal(estimateCost('injected', null, usage), null)
})

test('estimateCost: known provider (deepseek) with no/unknown model data → null', () => {
  const usage = { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }
  assert.equal(estimateCost('deepseek', null, usage), null, 'no models map at all')
  assert.equal(estimateCost('deepseek', {}, usage), null, 'empty models map')
  assert.equal(estimateCost('deepseek', { haiku: 'deepseek-v5-mystery' }, usage), null, 'model id with no price row')
})

// ---------- appendRunLog ----------

test('appendRunLog: creates the directory, appends lines, returns the running line count', () => {
  const base = tmpdir()
  const logPath = path.join(base, 'nested', 'dir', 'runs.jsonl')
  assert.equal(fs.existsSync(path.dirname(logPath)), false, 'nested dir does not exist yet')

  const r1 = appendRunLog({ topic: '虚构一号', n: 1 }, { logPath })
  assert.deepEqual(r1, { ok: true, path: logPath, lineCount: 1 })
  assert.equal(fs.existsSync(logPath), true)

  const r2 = appendRunLog({ topic: '虚构二号', n: 2 }, { logPath })
  assert.deepEqual(r2, { ok: true, path: logPath, lineCount: 2 })

  const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 2)
  assert.deepEqual(JSON.parse(lines[0]), { topic: '虚构一号', n: 1 })
  assert.deepEqual(JSON.parse(lines[1]), { topic: '虚构二号', n: 2 })
})

test('appendRunLog: an unwritable path never throws — returns {ok:false, error}', () => {
  const base = tmpdir()
  // A regular file standing where a directory is needed makes mkdirSync fail with ENOTDIR.
  const blocker = path.join(base, 'im-a-file-not-a-dir')
  fs.writeFileSync(blocker, 'x', 'utf8')
  const logPath = path.join(blocker, 'sub', 'runs.jsonl')

  assert.doesNotThrow(() => {
    const res = appendRunLog({ n: 1 }, { logPath })
    assert.equal(res.ok, false)
    assert.equal(typeof res.error, 'string')
    assert.ok(res.error.length > 0)
  })
})

test('appendRunLog: defaults to ~/.config/latepost-refiner/runs.jsonl when no logPath is given', async () => {
  const { DEFAULT_LOG_PATH } = await import('../universal/runlog.js')
  assert.equal(DEFAULT_LOG_PATH, path.join(os.homedir(), '.config', 'latepost-refiner', 'runs.jsonl'))
})

// ---------- jobs.js integration (mock-engine pattern from test/runjob-artifacts.test.js) ----------

function mockEngine() {
  const usage = { input: 12, output: 6, cacheRead: 0, cacheWrite: 0, agents: 0, failed: 0 }
  const webTelemetry = { searchCalls: 1, searchAttempts: 1, searchBilled: 1, searchCacheHits: 0, searchBudgetRejected: 0, searchFailures: 0, fetchCalls: 0, fetchCacheHits: 0, fetchJinaAttempts: 0, fetchJinaSuccess: 0, fetchJinaTokens: 0, fetchJinaUsageMissing: 0, fetchLocalAttempts: 0, fetchLocalSuccess: 0, fetchFailures: 0 }
  return {
    phase() {},
    log() {},
    usage: () => ({ ...usage }),
    webTelemetry: () => ({ ...webTelemetry }),
    parallel: async (thunks) => Promise.all(thunks.map((t) => t())),
    pipeline: async () => [],
    agent: async (_prompt, opts = {}) => {
      usage.agents++
      if (opts.label && opts.label.startsWith('refine:')) {
        return { path: 'unused.md', headings: ['## 开场'], key_fixes: [], open_questions: [] }
      }
      return null
    },
  }
}

test('runJob integration: a completed run appends exactly one log line with the right topic', async () => {
  const outputDir = tmpdir()
  const src = path.join(outputDir, 'src.md')
  fs.writeFileSync(src, '采访者：请介绍背景\n受访者：这是虚构样本，仅用于测试。\n', 'utf8')
  const runLogPath = path.join(tmpdir(), 'runs.jsonl')

  const result = await runJob({
    __engine: mockEngine(),
    files: [{ path: src }],
    topic: '虚构示例集团',
    date: '2026-07',
    outputDir,
    scope: ['refine'],
    verifyDepth: 'none',
    runLogPath,
  })

  assert.ok(result.runLog, 'runJob attaches a runLog summary')
  assert.equal(result.runLog.path, runLogPath)
  assert.equal(result.runLog.lineCount, 1)
  assert.equal(fs.existsSync(runLogPath), true)

  const lines = fs.readFileSync(runLogPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 1)
  const entry = JSON.parse(lines[0])
  assert.equal(entry.topic, '虚构示例集团')
  assert.equal(entry.engine, 'universal')
  assert.equal(entry.provider, 'injected')
  assert.equal(entry.webTelemetry.searchBilled, 1)
  assert.equal(entry.searchProvider, null)
  assert.deepEqual(entry.searchEstCost, { value: 0, currency: 'USD', note: 'No search provider configured' })
  assert.equal(entry.totalEstCost, null)
  assert.ok(['ok', 'fail', 'unavailable'].includes(entry.auditStatus))
})

test('runJob integration: params.runLog:false disables logging — no file is created', async () => {
  const outputDir = tmpdir()
  const src = path.join(outputDir, 'src.md')
  fs.writeFileSync(src, '采访者：请介绍背景\n受访者：这是虚构样本，仅用于测试。\n', 'utf8')
  const runLogPath = path.join(tmpdir(), 'never-created', 'runs.jsonl')

  const result = await runJob({
    __engine: mockEngine(),
    files: [{ path: src }],
    topic: '虚构示例集团二号',
    date: '2026-07',
    outputDir,
    scope: ['refine'],
    verifyDepth: 'none',
    runLogPath,
    runLog: false,
  })

  assert.equal(result.runLog, null)
  assert.equal(fs.existsSync(runLogPath), false)
})
