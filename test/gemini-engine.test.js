import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  makeGeminiEngine,
  GEMINI_MODELS,
  GEMINI_PROFILES,
  GEMINI_TRANSCRIBE_MODEL,
  GEMINI_REFINE_CHAR_BUDGET,
  GEMINI_SOURCE_PROTECTION_NOTE,
  resolveGeminiModel,
  resolveGeminiRouting,
  parseGeminiCachedTokens,
  thinkingLevelFor,
  formatTranscribeOffset,
  formatTranscribeInteraction,
  extractCustomVocabulary,
} from '../engines/gemini.js'
import { selectEngine, resolveProvider } from '../universal/jobs.js'
import { estimateCost, buildRunLogEntry } from '../universal/runlog.js'
import { makeRunTrace } from '../universal/trace.js'

function mockGeminiClient(responses, filesImpl = null) {
  const calls = []
  return {
    calls,
    models: {
      generateContent: async (params) => {
        calls.push(params)
        const next = responses.shift()
        assert.ok(next, `unexpected Gemini call #${calls.length}`)
        return typeof next === 'function' ? next(params, calls) : next
      },
    },
    ...(filesImpl ? { files: filesImpl } : {}),
  }
}

function geminiRes({
  text = '',
  parts = null,
  finishReason = 'STOP',
  blockReason = null,
  usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 50, thoughtsTokenCount: 20, cachedContentTokenCount: 40 },
  groundingMetadata = null,
  responseId = 'resp_test_1',
} = {}) {
  const contentParts = parts || (text ? [{ text }] : [])
  return {
    responseId,
    ...(blockReason ? { promptFeedback: { blockReason } } : {}),
    candidates: blockReason ? [] : [{
      content: { role: 'model', parts: contentParts },
      finishReason,
      ...(groundingMetadata ? { groundingMetadata } : {}),
    }],
    usageMetadata,
  }
}

test('Gemini profiles, model routing, thinkingLevel, and refine budgets behave as documented', () => {
  assert.deepEqual(GEMINI_MODELS, GEMINI_PROFILES.balanced)
  assert.equal(resolveGeminiModel('haiku', 'balanced'), 'gemini-4-hydrogen')
  assert.equal(resolveGeminiModel('opus', 'balanced'), 'gemini-4-hydrogen')
  assert.equal(resolveGeminiModel('opus', 'flagship'), 'gemini-4-neon')
  assert.equal(resolveGeminiModel('haiku', 'lite'), 'gemini-3.5-flash-lite')
  assert.equal(resolveGeminiModel('opus', 'lite'), 'gemini-4-hydrogen')
  assert.equal(resolveGeminiModel('gemini-4-carbon', 'balanced'), 'gemini-4-carbon')
  assert.deepEqual(resolveGeminiRouting({ scout: 'haiku', refine: 'opus' }, 'flagship'), {
    scout: 'gemini-4-hydrogen',
    refine: 'gemini-4-neon',
  })

  assert.equal(thinkingLevelFor('scout:A', null, 'gemini-4-hydrogen'), 'LOW')
  assert.equal(thinkingLevelFor('verify:1/2', null, 'gemini-4-hydrogen'), 'MEDIUM')
  assert.equal(thinkingLevelFor('refine:A', null, 'gemini-4-hydrogen'), 'HIGH')
  assert.equal(thinkingLevelFor('refine:A', 'xhigh', 'gemini-4-neon'), 'XHIGH')
  assert.equal(thinkingLevelFor('refine:A', 'high', 'gemini-2.5-pro'), null, '2.5 models skip thinkingLevel')
  assert.equal(GEMINI_REFINE_CHAR_BUDGET['gemini-4-hydrogen'], 24000)
  assert.match(GEMINI_SOURCE_PROTECTION_NOTE, /Paid Tier/)
  assert.match(GEMINI_SOURCE_PROTECTION_NOTE, /Free Tier|免费档/)
})

test('parseGeminiCachedTokens and usageMetadata accounting track input, output+thoughts, and cache hits', async () => {
  assert.equal(parseGeminiCachedTokens({ cachedContentTokenCount: 1234 }), 1234)
  assert.equal(parseGeminiCachedTokens({ cached_content_token_count: 567 }), 567)
  assert.equal(parseGeminiCachedTokens(null), 0)

  const client = mockGeminiClient([
    geminiRes({
      text: '{"ok":true}',
      usageMetadata: {
        promptTokenCount: 1000,
        toolUsePromptTokenCount: 200,
        candidatesTokenCount: 300,
        thoughtsTokenCount: 100,
        cachedContentTokenCount: 800,
      },
    }),
  ])
  const engine = makeGeminiEngine({ client, concurrency: 1 })
  const out = await engine.structured({ system: 'sys', user: 'usr' }, {
    model: 'haiku',
    label: 'scout:A',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  })
  assert.deepEqual(out, { ok: true })
  const u = engine.usage()
  assert.equal(u.input, 1200, 'prompt + toolUsePrompt')
  assert.equal(u.output, 400, 'candidates + thoughts')
  assert.equal(u.thoughts, 100)
  assert.equal(u.cacheRead, 800)
  assert.equal(u.byModel['gemini-4-hydrogen'].cacheRead, 800)

  // Verify request shape: systemInstruction + native JSON Schema + LOW thinking
  const req = client.calls[0]
  assert.equal(req.config.systemInstruction, 'sys')
  assert.equal(req.config.responseMimeType, 'application/json')
  assert.deepEqual(req.config.responseJsonSchema, { type: 'object', properties: { ok: { type: 'boolean' } } })
  assert.deepEqual(req.config.thinkingConfig, { thinkingLevel: 'LOW' })
})

test('Gemini online stages attach native googleSearch + urlContext and record groundingTelemetry', async () => {
  const client = mockGeminiClient([
    geminiRes({
      text: JSON.stringify({ resolved: [{ query: '云洲仪器', canonical: '云洲仪器', source: 'example.com' }], unresolved: [] }),
      groundingMetadata: {
        webSearchQueries: ['云洲仪器 官网', '云洲仪器 创始人'],
        groundingChunks: [
          { web: { uri: 'https://example.com/about', title: '云洲仪器' } },
          { web: { uri: 'https://news.example.org/story', title: '报道' } },
        ],
      },
    }),
  ])
  const engine = makeGeminiEngine({ client, concurrency: 1 })
  const res = await engine.structured('verify prompt', {
    model: 'sonnet',
    label: 'verify:1/1',
    online: true,
    schema: { type: 'object', properties: { resolved: { type: 'array' }, unresolved: { type: 'array' } } },
  })
  assert.equal(res.resolved.length, 1)
  const tools = client.calls[0].config.tools
  assert.ok(tools.some((t) => t.googleSearch), 'googleSearch enabled')
  assert.ok(tools.some((t) => t.urlContext), 'urlContext enabled')

  const gm = engine.groundingTelemetry()
  assert.equal(gm.groundingCalls, 1)
  assert.equal(gm.webSearchQueries, 2)
  assert.equal(gm.groundedChunks, 2)
  assert.equal(gm.uniqueUrls, 2)
  assert.ok(gm.urls.includes('https://example.com/about'))
})

test('Gemini multi-turn agent replays raw candidate.content preserving thoughtSignature across tool turns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-thought-sig-'))
  const src = path.join(dir, 'src.md')
  fs.writeFileSync(src, '记者：你好\n受访者：测试内容\n', 'utf8')

  const turn1ModelParts = [
    { thought: true, text: 'let me read the file first', thoughtSignature: 'opaque_sig_turn_1' },
    { functionCall: { id: 'fc_read_1', name: 'Read', args: { file_path: src } }, thoughtSignature: 'opaque_sig_fc_1' },
  ]
  const turn2ModelParts = [
    { functionCall: { id: 'fc_so_1', name: 'structured_output', args: { ok: true } } },
  ]
  const client = mockGeminiClient([
    geminiRes({ parts: turn1ModelParts }),
    geminiRes({ parts: turn2ModelParts }),
  ])
  const engine = makeGeminiEngine({
    client,
    concurrency: 1,
    filePolicy: { readRoots: [], writeRoots: [dir], readPaths: [src] },
  })
  const result = await engine.agent('read and submit', {
    model: 'opus',
    label: 'scout:A',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  })
  assert.deepEqual(result, { ok: true })
  assert.equal(client.calls.length, 2)
  const replayedModelTurn = client.calls[1].contents.find((c) => c.role === 'model')
  assert.equal(replayedModelTurn.parts[0].thoughtSignature, 'opaque_sig_turn_1')
  assert.equal(replayedModelTurn.parts[1].thoughtSignature, 'opaque_sig_fc_1')
  const toolTurn = client.calls[1].contents.find((c) => c.role === 'user' && c.parts?.[0]?.functionResponse)
  assert.equal(toolTurn.parts[0].functionResponse.name, 'Read')
  assert.match(toolTurn.parts[0].functionResponse.response.output, /测试内容/)
})

test('Gemini complete() strips fences and self-corrects on validation failure without Write tool', async () => {
  const client = mockGeminiClient([
    geminiRes({ text: '```markdown\nbad envelope\n```' }),
    geminiRes({ text: '<!-- LRB_TURN_CONTRACT v2 -->\ngood envelope' }),
  ])
  const engine = makeGeminiEngine({ client, concurrency: 1 })
  let attempts = 0
  const text = await engine.complete({ system: 'rules', user: 'draft' }, {
    model: 'opus',
    label: 'refine:A',
    validateText: (candidate) => {
      attempts += 1
      if (!candidate.startsWith('<!-- LRB_TURN_CONTRACT v2 -->')) {
        return { ok: false, code: 'TURN_CONTRACT_HEADER_MISSING', message: '缺少契约头' }
      }
      return { ok: true }
    },
  })
  assert.equal(attempts, 2)
  assert.equal(client.calls.length, 2)
  assert.match(text, /^<!-- LRB_TURN_CONTRACT v2 -->/)
  assert.match(client.calls[1].contents.at(-1).parts[0].text, /TURN_CONTRACT_HEADER_MISSING/)
})

test('Gemini safety block emits typed CONTENT_FILTER and trace persists providerSignal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-safety-'))
  const trace = makeRunTrace(dir)
  const client = mockGeminiClient([
    geminiRes({ finishReason: 'PROHIBITED_CONTENT', text: '' }),
  ])
  const engine = makeGeminiEngine({
    client,
    concurrency: 1,
    onAgentEvent: (ev) => trace.agent(ev),
  })
  const out = await engine.complete('sensitive prompt', { model: 'opus', label: 'refine:A' })
  assert.equal(out, null)
  const failures = engine.failures()
  assert.equal(failures.length, 1)
  assert.equal(failures[0].code, 'CONTENT_FILTER')
  assert.equal(failures[0].providerSignal.provider, 'gemini')
  assert.equal(failures[0].providerSignal.finishReason, 'PROHIBITED_CONTENT')

  const events = fs.readFileSync(trace.eventsPath, 'utf8').trim().split('\n').map(JSON.parse)
  const failedEv = events.find((e) => e.type === 'agent.failed')
  assert.equal(failedEv.providerSignal.provider, 'gemini')
  assert.equal(failedEv.providerSignal.finishReason, 'PROHIBITED_CONTENT')
})

test('Gemini transcribeMedia reads inline audio/PDF and counts usage', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-media-'))
  const audioPath = path.join(dir, 'interview.m4a')
  fs.writeFileSync(audioPath, Buffer.from('fake-m4a-bytes'))

  const client = mockGeminiClient([
    geminiRes({ text: '说话人 1 00:00\n请介绍一下背景。\n\n说话人 2 00:05\n我们今年做了三次迭代。' }),
  ])
  const engine = makeGeminiEngine({ client, concurrency: 1 })
  const md = await engine.transcribeMedia(audioPath, { topic: '测试访谈' })
  assert.match(md, /说话人 1 00:00/)
  assert.match(md, /三次迭代/)
  const part = client.calls[0].contents[0].parts[0]
  assert.equal(part.inlineData.mimeType, 'audio/mp4')
  assert.equal(part.inlineData.data, Buffer.from('fake-m4a-bytes').toString('base64'))
  assert.equal(engine.usage().agents, 1)
})

test('Gemini Transcribe 1 formats diarized word_info, extracts vocabulary, cleans up uploads, and falls back >15m', async () => {
  assert.equal(formatTranscribeOffset('0.100s'), '00:00')
  assert.equal(formatTranscribeOffset('65.400s'), '01:05')
  assert.equal(formatTranscribeOffset('3665.2s'), '01:01:05')
  assert.deepEqual(
    extractCustomVocabulary({ topic: '云洲仪器', background: '受访者谈「图雅精密」与 SaaS 平台', customVocabulary: ['云洲仪器', 'KFrame'] }),
    ['云洲仪器', 'KFrame', '图雅精密', 'SaaS'],
  )
  assert.equal(
    formatTranscribeInteraction({
      steps: [{
        content: [{
          annotations: [
            { type: 'word_info', text: '我们', speaker: 'spk:0', start_offset: '1.2s' },
            { type: 'word_info', text: '试过', speaker: 'spk:0', start_offset: '1.6s' },
            { type: 'word_info', text: 'GPT-4', speaker: 'spk:0', start_offset: '2.0s' },
            { type: 'word_info', text: 'Model', speaker: 'spk:0', start_offset: '2.5s' },
            { type: 'word_info', text: '效果', speaker: 'spk:1', start_offset: '65.0s' },
            { type: 'word_info', text: '不错。', speaker: 'spk:1', start_offset: '65.4s' },
          ],
        }],
      }],
    }),
    '说话人 1 00:01\n我们试过GPT-4 Model\n\n说话人 2 01:05\n效果不错。',
  )

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-transcribe1-'))
  const audioPath = path.join(dir, 'interview.mp3')
  fs.writeFileSync(audioPath, Buffer.from('fake-mp3'))

  const interactionCalls = []
  let deletedName = null
  const logs = []
  const client = {
    models: { generateContent: async () => { throw new Error('generateContent must not run when interactions API is available') } },
    files: {
      upload: async () => ({ name: 'files/abc', uri: 'https://files.example/abc', mimeType: 'audio/mpeg', state: 'ACTIVE' }),
      delete: async ({ name }) => { deletedName = name },
    },
    interactions: {
      create: async (params) => {
        interactionCalls.push(params)
        if (interactionCalls.length === 1) throw new Error('Speaker diarization exceeds 15 minutes limit')
        return {
          output_text: '纯逐字长音频转写正文。',
          usage: { total_input_tokens: 10000, total_output_tokens: 1000 },
        }
      },
    },
  }
  const engine = makeGeminiEngine({ client, concurrency: 1, onLog: (m) => logs.push(m) })
  const md = await engine.transcribeMedia(audioPath, { topic: '启明光学', background: '聊 SaaS 业务' })
  assert.equal(md, '纯逐字长音频转写正文。')
  assert.equal(interactionCalls.length, 2)
  assert.equal(interactionCalls[0].model, GEMINI_TRANSCRIBE_MODEL)
  assert.equal(interactionCalls[0].generation_config.transcription_config.mode.diarization_mode, 'speaker')
  assert.deepEqual(interactionCalls[0].generation_config.transcription_config.custom_vocabulary, ['启明光学', 'SaaS'])
  assert.equal(interactionCalls[1].generation_config.transcription_config.mode.diarization_mode, undefined)
  assert.equal(deletedName, 'files/abc')
  assert.ok(logs.some((l) => l.includes('15 分钟')))
  assert.equal(engine.usage().byModel['gemini-transcribe-1'].input, 10000)
})

test('selectEngine & resolveProvider cleanly select Gemini or DeepSeek, and runlog prices Gemini accurately', () => {
  assert.equal(resolveProvider({ env: { GEMINI_API_KEY: 'g' } }), 'gemini')
  assert.equal(resolveProvider({ env: { DEEPSEEK_API_KEY: 'd', GEMINI_API_KEY: 'g' } }), 'deepseek', 'existing DeepSeek default stays backward compatible')
  assert.equal(resolveProvider({ provider: 'gemini', env: { DEEPSEEK_API_KEY: 'd', GEMINI_API_KEY: 'g' } }), 'gemini')

  const sel = selectEngine({ provider: 'gemini', geminiProfile: 'flagship', env: { GEMINI_API_KEY: 'g-test' } })
  assert.equal(sel.provider, 'gemini')
  assert.equal(sel.profile, 'flagship')
  assert.equal(sel.info.nativeSearch, true)
  assert.deepEqual(sel.engine.refineBudget('opus'), { model: 'gemini-4-neon', budget: 24000 })

  // Gemini 4 cache read is 5% ($0.075 for hydrogen); 3.8-flash standard (post-2027-01-01) is $1.50/$0.15/$7.50,
  // while pre-2027-01-01 promo is $0.75/$0.075/$3.75.
  // Post-2027-01-01 (default base):
  //   3.8-flash: fresh=2000*1.50 + cache=8000*0.15 + out=1000*7.50 = 3000+1200+7500 = 11700 / 1e6 = 0.0117
  //   4-hydrogen: fresh=1000*1.50 + cache=9000*0.075 + out=2000*7.50 = 1500+675+15000 = 17175 / 1e6 = 0.017175
  //   total = 0.028875
  const usageSample = {
    input: 20000,
    output: 3000,
    cacheRead: 17000,
    byModel: {
      'gemini-3.8-flash': { input: 10000, output: 1000, cacheRead: 8000 },
      'gemini-4-hydrogen': { input: 10000, output: 2000, cacheRead: 9000 },
    },
  }
  assert.deepEqual(estimateCost('gemini', null, usageSample), { value: 0.028875, currency: 'USD', note: null })
  // Pre-2027-01-01 promo for 3.8-flash: (2000*0.75 + 8000*0.075 + 1000*3.75) = 5850 → 0.00585 + 0.017175 = 0.023025
  assert.deepEqual(
    estimateCost('gemini', null, usageSample, { at: '2026-12-18T00:00:00Z' }),
    { value: 0.023025, currency: 'USD', note: null },
  )
  // Gemini 4 cacheWrite 1.25× starting 2027-01-12:
  //   fresh=1000*1.50 + cacheRead=0 + out=1000*7.50 + cacheWrite=2000*1.50*1.25 = 1500+7500+3750 = 12750 / 1e6 = 0.01275
  assert.deepEqual(
    estimateCost('gemini', null, { byModel: { 'gemini-4-hydrogen': { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 2000 } } }, { at: '2027-01-15T00:00:00Z' }),
    { value: 0.01275, currency: 'USD', note: null },
  )
  // gemini-transcribe-1 pricing: 100k*1.25 + 10k*7.50 = 200000 / 1e6 = 0.2
  assert.deepEqual(
    estimateCost('gemini', null, { byModel: { 'gemini-transcribe-1': { input: 100000, output: 10000, cacheRead: 0 } } }),
    { value: 0.2, currency: 'USD', note: null },
  )

  const entry = buildRunLogEntry({
    provider: 'gemini',
    models: { haiku: 'gemini-4-hydrogen', opus: 'gemini-4-hydrogen' },
    result: {
      startedAt: '2026-12-18T00:00:00Z',
      usage: { input: 10000, output: 1000, cacheRead: 8000, byModel: { 'gemini-4-hydrogen': { input: 10000, output: 1000, cacheRead: 8000 } } },
    },
    searchProvider: 'google-grounding',
    groundingTelemetry: { webSearchQueries: 5 },
  })
  assert.equal(entry.searchProvider, 'google-grounding')
  assert.match(entry.searchEstCost.note, /5 queries.*5,000 free\/mo.*\$14 \/ 1,000/)
  // fresh=2000*1.50 + cache=8000*0.075 + out=1000*7.50 = 3000+600+7500 = 11100 / 1e6 = 0.0111
  assert.equal(entry.estCost.value, 0.0111)
})
