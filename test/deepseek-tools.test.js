import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  makeDeepSeekEngine,
  cleanDeepSeekOcrText,
  inspectWavHeader,
  DEEPSEEK_OCR_ENDPOINT,
  DEEPSEEK_ASR_ENDPOINT,
  DEEPSEEK_MODELS,
  resolveDeepSeekModel,
} from '../engines/deepseek.js'
import { runJob, JobConfigError } from '../universal/jobs.js'

function tmpdir(prefix = 'lpr-ds-tools-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function makeWavBuffer({ channels = 1, sampleRate = 16000, bitsPerSample = 16, durationSec = 2, dataBytesOverride } = {}) {
  const bytesPerSample = bitsPerSample / 8
  const dataBytes = dataBytesOverride != null ? dataBytesOverride : Math.floor(sampleRate * channels * bytesPerSample * durationSec)
  const actualDataLen = dataBytesOverride != null ? 0 : dataBytes
  const buf = Buffer.alloc(44 + actualDataLen)
  buf.write('RIFF', 0, 4, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 4, 'ascii')
  buf.write('fmt ', 12, 4, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28)
  buf.writeUInt16LE(channels * bytesPerSample, 32)
  buf.writeUInt16LE(bitsPerSample, 34)
  buf.write('data', 36, 4, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  return buf
}

function mockResp({ status = 200, text, json } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    text: async () => (text !== undefined ? text : JSON.stringify(json)),
    json: async () => (json !== undefined ? json : JSON.parse(text)),
  }
}

test('cleanDeepSeekOcrText strips layout labels and boxes while keeping real content', () => {
  assert.equal(cleanDeepSeekOcrText('纯文本\n\n第二段'), '纯文本\n\n第二段')
  const withLabels = '<｜ref｜>text<｜/ref｜><｜box｜>[[10, 20, 900, 80]]<｜/box｜>\n记者：你好。\n<｜ref｜>sub_title<｜/ref｜><｜box｜>[[10, 90, 500, 120]]<｜/box｜>\n背景介绍'
  assert.equal(cleanDeepSeekOcrText(withLabels), '记者：你好。\n背景介绍')
  const withRealRef = '<｜ref｜>第一章 融资<｜/ref｜><｜box｜>[[52, 40, 948, 96]]<｜/box｜>\n正文内容'
  assert.equal(cleanDeepSeekOcrText(withRealRef), '第一章 融资\n正文内容')
})

test('inspectWavHeader validates PCM16 sample rate, channels, and duration', () => {
  const mono = inspectWavHeader(makeWavBuffer({ channels: 1, sampleRate: 16000, durationSec: 1 }))
  assert.equal(mono.isPcm16, true)
  assert.equal(mono.channels, 1)
  assert.equal(mono.durationSec, 1)

  const stereoLong = inspectWavHeader(makeWavBuffer({ channels: 2, sampleRate: 48000, dataBytesOverride: 48000 * 2 * 2 * 150 }))
  assert.equal(stereoLong.isPcm16, true)
  assert.equal(stereoLong.durationSec, 150)

  const badRate = inspectWavHeader(makeWavBuffer({ sampleRate: 12345, durationSec: 1 }))
  assert.equal(badRate.isPcm16, false)
  assert.equal(inspectWavHeader(Buffer.from('not-a-wav')), null)
})

test('resolveDeepSeekModel defaults to deepseek-flash and normalizes legacy aliases', () => {
  assert.equal(DEEPSEEK_MODELS.haiku, 'deepseek-flash')
  assert.equal(resolveDeepSeekModel('sonnet'), 'deepseek-flash')
  assert.equal(resolveDeepSeekModel('deepseek-v4-flash'), 'deepseek-flash')
  assert.equal(resolveDeepSeekModel('deepseek-v4-flash-vision-exp'), 'deepseek-flash')
  assert.equal(resolveDeepSeekModel('deepseek-v4-pro'), 'deepseek-v4-pro')
})

test('DeepSeek OCR handles keep-alive newlines, strict 2-field multipart, page sorting, and HTTP 200 error bodies', async () => {
  const dir = tmpdir()
  const pdf = path.join(dir, 'deck.pdf')
  fs.writeFileSync(pdf, Buffer.from('%PDF-1.4 fake'))

  const seen = []
  const logs = []
  const engine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    onLog: (m) => logs.push(m),
    fetchImpl: async (url, init) => {
      seen.push({ url, init })
      return mockResp({
        status: 200,
        text: '\n\n\n' + JSON.stringify({
          id: 'ocr-1',
          object: 'ocr.result',
          purpose: 'text_recognition',
          page_count: 2,
          pages: [
            { index: 1, text: '第二页内容', finish_reason: 'length' },
            { index: 0, text: '<｜ref｜>text<｜/ref｜><｜box｜>[[0,0,100,100]]<｜/box｜>\n第一页内容', finish_reason: 'stop' },
          ],
        }),
      })
    },
  })

  const md = await engine.transcribeMedia(pdf)
  assert.equal(md, '第一页内容\n\n第二页内容')
  assert.equal(seen[0].url, DEEPSEEK_OCR_ENDPOINT)
  assert.equal(seen[0].init.headers.Authorization, 'Bearer ds-key')
  assert.deepEqual([...seen[0].init.body.keys()].sort(), ['file', 'purpose'])
  assert.equal(seen[0].init.body.get('purpose'), 'text_recognition')
  assert.ok(logs.some((l) => l.includes('第 2 页达到输出上限')))
  assert.deepEqual(engine.mediaTelemetry(), { ocrCalls: 1, ocrPages: 2, asrCalls: 0, asrDurationMs: 0, asrBilledSeconds: 0 })

  // HTTP 200 async failure (e.g., timeout) must throw without billing
  let calls = 0
  const failing = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    fetchImpl: async () => {
      calls += 1
      return mockResp({
        status: 200,
        text: '\n' + JSON.stringify({ error: { message: 'OCR did not finish in time', code: 'gateway_timeout_error' } }),
      })
    },
  })
  await assert.rejects(() => failing.transcribeMedia(pdf), /OCR did not finish in time/)
  assert.equal(calls, 1, 'timeout error inside HTTP 200 is not retried')
  assert.equal(failing.mediaTelemetry().ocrPages, 0)
})

test('DeepSeek ASR sends short mono WAV directly, segments .m4a via ffmpeg, and warns on stereo fallback without ffmpeg', async () => {
  const dir = tmpdir()
  const monoWav = path.join(dir, 'short.wav')
  fs.writeFileSync(monoWav, makeWavBuffer({ channels: 1, sampleRate: 16000, durationSec: 1 }))

  const calls = []
  const engine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    fetchImpl: async (url, init) => {
      calls.push({ url, keys: [...init.body.keys()] })
      return mockResp({ json: { request_id: 'r1', text: '今天聊聊研发进展。', duration_ms: 1200 } })
    },
    runFfmpeg: () => { throw new Error('ffmpeg must not run for short mono PCM16 WAV') },
  })
  const text = await engine.transcribeMedia(monoWav)
  assert.equal(text, '今天聊聊研发进展。')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, DEEPSEEK_ASR_ENDPOINT)
  assert.deepEqual(calls[0].keys, ['file'])
  assert.deepEqual(engine.mediaTelemetry(), { ocrCalls: 0, ocrPages: 0, asrCalls: 1, asrDurationMs: 1200, asrBilledSeconds: 2 })

  // .m4a segmented via injected runFfmpeg
  const m4a = path.join(dir, 'interview.m4a')
  fs.writeFileSync(m4a, Buffer.from('fake-m4a'))
  let segIdx = 0
  const segEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    runFfmpeg: (_src, outDir) => {
      const p1 = path.join(outDir, 'seg-0000.wav')
      const p2 = path.join(outDir, 'seg-0001.wav')
      fs.writeFileSync(p1, makeWavBuffer({ durationSec: 1 }))
      fs.writeFileSync(p2, makeWavBuffer({ durationSec: 1 }))
      return [p1, p2]
    },
    fetchImpl: async () => {
      segIdx += 1
      return mockResp({ json: { text: `第${segIdx}段`, duration_ms: 1000 } })
    },
  })
  assert.equal(await segEngine.transcribeMedia(m4a), '第1段\n\n第2段')
  assert.equal(segEngine.mediaTelemetry().asrCalls, 2)
  assert.equal(segEngine.mediaTelemetry().asrBilledSeconds, 2)

  // Missing ffmpeg for .m4a throws an actionable error
  const noFfmpeg = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    runFfmpeg: () => { throw Object.assign(new Error('spawnSync ffmpeg ENOENT'), { code: 'ENOENT' }) },
  })
  await assert.rejects(() => noFfmpeg.transcribeMedia(m4a), /ffmpeg.*--provider gemini/)

  // Stereo WAV falls back to direct left-channel recognition when ffmpeg is absent
  const stereoWav = path.join(dir, 'stereo.wav')
  fs.writeFileSync(stereoWav, makeWavBuffer({ channels: 2, sampleRate: 16000, durationSec: 1 }))
  const stereoLogs = []
  const stereoEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    onLog: (m) => stereoLogs.push(m),
    runFfmpeg: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    fetchImpl: async () => mockResp({ json: { text: '左声道内容', duration_ms: 1000 } }),
  })
  assert.equal(await stereoEngine.transcribeMedia(stereoWav), '左声道内容')
  assert.ok(stereoLogs.some((l) => l.includes('仅识别左声道')))

  // Stereo WAV API error after successful ffmpeg must NOT fall back to a second direct upload
  let apiHits = 0
  const stereoApiFail = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    runFfmpeg: (_src, outDir) => {
      const p = path.join(outDir, 'seg-0000.wav')
      fs.writeFileSync(p, makeWavBuffer({ durationSec: 1 }))
      return [p]
    },
    fetchImpl: async () => {
      apiHits += 1
      return mockResp({ status: 401, json: { error: { message: 'invalid key' } } })
    },
  })
  await assert.rejects(() => stereoApiFail.transcribeMedia(stereoWav), /HTTP 401/)
  assert.equal(apiHits, 1)
})

test('runJob records deepseek-search and deepseek-fetch by default with DEEPSEEK_API_KEY and avoids missing-Tavily warning', async () => {
  const dir = tmpdir()
  const src = path.join(dir, 'note.md')
  fs.writeFileSync(src, '记者：今年营收多少？\n受访者：大约八千万元。\n', 'utf8')
  const notices = []
  const dsEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {
      chat: {
        completions: {
          create: async () => ({
            choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        },
      },
    },
  })
  const origTavily = process.env.TAVILY_API_KEY
  const origSerper = process.env.SERPER_API_KEY
  delete process.env.TAVILY_API_KEY
  delete process.env.SERPER_API_KEY
  try {
    const res = await runJob({
      __engine: dsEngine,
      files: [{ path: src }],
      topic: '默认搜索测试',
      outputDir: path.join(dir, 'out'),
      scope: ['refine'],
      verifyDepth: 'key',
      runLog: false,
    }, { onNotice: (m) => notices.push(m) })
    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'))
    assert.equal(manifest.config.searchProvider, 'deepseek-search')
    assert.equal(manifest.config.fetchProvider, 'deepseek-fetch+jina-reader+local-fallback')
    assert.ok(notices.some((n) => n.includes('DeepSeek Search/Fetch API')))
    assert.equal(notices.some((n) => n.includes('降级为不联网')), false)
  } finally {
    if (origTavily !== undefined) process.env.TAVILY_API_KEY = origTavily
    if (origSerper !== undefined) process.env.SERPER_API_KEY = origSerper
  }
})

test('runJob rejects audio via DeepSeek cleanly when ffmpeg is unavailable and surfaces JobConfigError', async () => {
  const dir = tmpdir()
  const m4a = path.join(dir, 'clip.m4a')
  fs.writeFileSync(m4a, Buffer.from('fake-m4a'))
  const dsEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    runFfmpeg: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
  })
  await assert.rejects(
    runJob({
      __engine: dsEngine,
      files: [{ path: m4a }],
      topic: '音频失败测试',
      outputDir: path.join(dir, 'out'),
      scope: ['refine'],
      runLog: false,
    }),
    (err) => err instanceof JobConfigError && /ffmpeg/.test(err.message),
  )
})

test('runJob routes .wav through DeepSeek ASR and records mediaTelemetry + mediaEstCost plus tavily/jina override routing', async () => {
  const dir = tmpdir()
  const wav = path.join(dir, 'clip.wav')
  fs.writeFileSync(wav, makeWavBuffer({ channels: 1, sampleRate: 16000, durationSec: 1 }))
  const runLogPath = path.join(dir, 'runs.jsonl')
  const dsEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {
      chat: {
        completions: {
          create: async () => ({
            choices: [{ message: { content: '{}' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        },
      },
    },
    fetchImpl: async () => mockResp({ json: { text: '这是一段用于测试的语音内容。', duration_ms: 2500 } }),
  })
  const res = await runJob({
    __engine: dsEngine,
    tavilyKey: 'tvly-override',
    jinaKey: 'jina-override',
    files: [{ path: wav }],
    topic: '语音记账测试',
    outputDir: path.join(dir, 'out'),
    scope: ['refine'],
    verifyDepth: 'none',
    runLogPath,
  })
  const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'))
  assert.equal(manifest.config.searchProvider, 'tavily')
  assert.equal(manifest.config.fetchProvider, 'jina-reader+deepseek-fetch+local-fallback')
  assert.deepEqual(manifest.mediaTelemetry, { ocrCalls: 0, ocrPages: 0, asrCalls: 1, asrDurationMs: 2500, asrBilledSeconds: 3 })
  const logEntry = JSON.parse(fs.readFileSync(runLogPath, 'utf8').trim())
  assert.equal(logEntry.mediaEstCost.value, 0.00009667)
  assert.equal(logEntry.mediaTelemetry.asrBilledSeconds, 3)

  // .ogg returning HTTP 400 falls back to ffmpeg segmentation
  const ogg = path.join(dir, 'long.ogg')
  fs.writeFileSync(ogg, Buffer.from('OggS-fake'))
  let oggHits = 0
  const oggEngine = makeDeepSeekEngine({
    apiKey: 'ds-key',
    client: {},
    runFfmpeg: (_src, outDir) => {
      const p = path.join(outDir, 'seg-0000.wav')
      fs.writeFileSync(p, makeWavBuffer({ durationSec: 1 }))
      return [p]
    },
    fetchImpl: async () => {
      oggHits += 1
      if (oggHits === 1) return mockResp({ status: 400, json: { error: { message: 'audio too long' } } })
      return mockResp({ json: { text: '分段后成功', duration_ms: 1000 } })
    },
  })
  assert.equal(await oggEngine.transcribeMedia(ogg), '分段后成功')
  assert.equal(oggHits, 2)
})
