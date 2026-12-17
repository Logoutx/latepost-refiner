import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { scoutPrompt, refinePrompt } from '../core/prompts.js'
import { makeGeminiEngine } from '../engines/gemini.js'
import { runJob, JobConfigError } from '../universal/jobs.js'
import { parseArgs, buildRunParams, HELP_TEXT } from '../universal/cli.js'
import { createAppServer } from '../universal/server.js'
import { Readable, Writable } from 'node:stream'

function tmpdir(prefix = 'lpr-eff-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function commonPrefixLen(a, b) {
  let i = 0
  const max = Math.min(a.length, b.length)
  while (i < max && a[i] === b[i]) i += 1
  return i
}

test('prompt prefix caching: multi-chunk refinePrompt and multi-file scoutPrompt share large identical prefixes', () => {
  const glossary = '# 校对表\n- **云洲仪器** ← 云州仪器 ｜ 水质监测公司\n- **沈其安** ← 沈奇安 ｜ 创始人\n'
  const a = { background: '一次关于云洲仪器业务复盘的深度访谈。', headingPolicy: 'regenerate' }
  const f1 = {
    path: '/tmp/a.md', refinePath: '/tmp/a.turns.md', outPath: '/out/Transcripts/A.md',
    label: 'A', title: 'A', subtitle: '*sub*', lines: 800,
    refineContract: { records: [{ id: 'T000001' }, { id: 'T000002' }] },
  }
  const c1 = { idx: 1, count: 4, startLine: 1, endLine: 200, isFirst: true, isLast: false, inputPath: '/tmp/a.part1.md', turnIds: ['T000001'] }
  const c2 = { idx: 2, count: 4, startLine: 201, endLine: 400, isFirst: false, isLast: false, inputPath: '/tmp/a.part2.md', turnIds: ['T000002'] }

  // Turn IR v2 chunk prompts share entire rules + editorial spec + glossary prefix
  const p1 = refinePrompt(f1, glossary, {}, a, c1)
  const p2 = refinePrompt(f1, glossary, {}, a, c2)
  const sharedTurnIr = commonPrefixLen(p1, p2)
  assert.ok(sharedTurnIr > 2000, `expected >2000 identical prefix chars for Turn IR v2 chunks, got ${sharedTurnIr}`)
  assert.ok(p1.slice(0, sharedTurnIr).includes('云洲仪器'), 'shared prefix includes glossary')

  // Legacy chunked refinePrompt also shares RULES + glossary prefix (no chunk index on line 1!)
  const fLegacy = { ...f1, refineContract: null }
  const lp1 = refinePrompt(fLegacy, glossary, {}, a, c1)
  const lp2 = refinePrompt(fLegacy, glossary, {}, a, c2)
  const sharedLegacy = commonPrefixLen(lp1, lp2)
  assert.ok(sharedLegacy > 2200, `expected >2200 identical prefix chars for legacy chunks, got ${sharedLegacy}`)

  // Multi-file scoutPrompt shares entire rules + background prefix
  const s1 = scoutPrompt({ path: '/tmp/file1.md', label: 'F1', lines: 200 }, a)
  const s2 = scoutPrompt({ path: '/tmp/file2.md', label: 'F2', lines: 300 }, a)
  const sharedScout = commonPrefixLen(s1, s2)
  assert.ok(sharedScout > 1000, `expected >1000 identical prefix chars across scout files, got ${sharedScout}`)
})

test('Direct fast-path + Checkpoint --resume + Derivatives-only resume work end-to-end on Gemini engine', async () => {
  const dir = tmpdir('lpr-direct-resume-')
  const src = path.join(dir, '访谈A.md')
  const sourceText = [
    '记者 00:01',
    '请介绍一下云洲仪器在 2025 年的核心产品进展，以及团队目前的规模情况。',
    '',
    '沈其安 00:15',
    '嗯，我们云洲仪器在 2025 年重点推出了第三代水质监测仪，研发团队现在有 60 个人，今年营收目标是 1.2 亿元。',
    '',
    '记者 00:45',
    '明年在海外市场方面有哪些具体计划？',
    '',
    '沈其安 01:00',
    '我们计划明年上半年先进入东南亚市场，首批签约了 12 家本地渠道商，预计带来 3000 万元新增订单。',
  ].join('\n') + '\n'
  fs.writeFileSync(src, sourceText, 'utf8')

  const calls = []
  const makeClient = () => ({
    models: {
      generateContent: async (params) => {
        const userText = params.contents?.[0]?.parts?.[0]?.text || ''
        const sysText = params.config?.systemInstruction || ''
        const isJson = params.config?.responseMimeType === 'application/json'
        const hasSearch = Array.isArray(params.config?.tools) && params.config.tools.some((t) => t.googleSearch)
        const hasFileTools = Array.isArray(params.config?.tools) && params.config.tools.some((t) => t.functionDeclarations)
        calls.push({ isJson, hasSearch, hasFileTools, model: params.model, sysLen: sysText.length })

        let outText
        if (isJson && hasSearch) {
          // Direct native-grounded Verify
          outText = JSON.stringify({
            resolved: [
              { query: '云洲仪器', canonical: '云洲仪器', identity: '水质监测公司', source: 'example.com 官网', two_key: true },
              { query: '沈其安', canonical: '沈其安', identity: '云洲仪器创始人', source: 'example.com 官网显示沈其安', name_script_exact: true, two_key: true },
            ],
            unresolved: [],
            contested: [],
          })
        } else if (isJson && sysText.includes('侦察')) {
          outText = JSON.stringify({
            speakers: [
              { label: '记者', role: '记者', output_label: '记者', output_label_confidence: 'high', sample: '记者 00:01' },
              { label: '沈其安', role: '受访者', identity: '云洲仪器创始人', output_label: '沈其安', output_label_confidence: 'high', sample: '沈其安 00:15' },
            ],
            people: [{ canonical: '沈其安', variants: ['沈奇安'], public_figure: true, hint: '云洲仪器创始人' }],
            brands: [{ canonical: '云洲仪器', variants: ['云州仪器'], suspect_asr: true, hint: '水质监测公司' }],
            terms: [],
            errors: [],
            themes: ['产品进展', '海外计划'],
            has_existing_headings: false,
            ending_anchor: { line: 11, text: '我们计划明年上半年先进入东南亚市场，首批签约了 12 家本地渠道商，预计带来 3000 万元新增订单。' },
            special_notes: [],
          })
        } else if (isJson && sysText.includes('疑似同指')) {
          outText = JSON.stringify({ suspects: [] })
        } else if (isJson && sysText.includes('目录身份定稿')) {
          outText = JSON.stringify({
            interviewee_name: '沈其安',
            organization_name: '云洲仪器',
            role_title: '创始人',
            interviewee_intro: '云洲仪器创始人，负责产品与海外拓展。',
            speaker_assignments: [],
            confidence: 'high',
            evidence: '源稿中沈其安直接介绍公司情况。',
          })
        } else if (sysText.includes('LRB_TURN_CONTRACT v2')) {
          // Direct single-turn Turn IR v2 Refine — transform envelope without Write tool!
          const m = userText.match(/<结构化输入草稿>\n([\s\S]*?)\n<\/结构化输入草稿>/)
          assert.ok(m, 'Direct Turn IR prompt inlines the envelope')
          outText = m[1]
            .replace('<!-- LRB_OUTPUT_BLOCK sources=T000001 disposition=keep -->', '## 产品与海外规划\n\n<!-- LRB_OUTPUT_BLOCK sources=T000001 disposition=keep -->')
            .replace('嗯，我们云洲仪器', '我们云洲仪器')
        } else if (hasFileTools && userText.includes('访谈总结')) {
          // Summary agent writes deliverable via Write tool
          const target = path.join(outDir, '云洲仪器访谈总结.md')
          const alreadyWritten = params.contents.some((c) => c.parts?.some((p) => p.functionResponse?.name === 'Write'))
          if (!alreadyWritten) {
            return {
              candidates: [{
                content: {
                  role: 'model',
                  parts: [{
                    functionCall: {
                      id: 'fc_w1',
                      name: 'Write',
                      args: {
                        file_path: target,
                        content: '# 云洲仪器访谈总结\n\n*采访时间 2026-12*\n\n## 分类要点\n### 产品与业务\n- 2025 年推出第三代水质监测仪，研发团队 60 人【访谈】，营收目标 1.2 亿元【访谈】。\n- 明年上半年进入东南亚市场，首批签约 12 家本地渠道商【访谈】，预计新增订单 3000 万元【访谈】。\n',
                      },
                    },
                  }],
                },
                finishReason: 'STOP',
              }],
              usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 40, cachedContentTokenCount: 0 },
            }
          }
          outText = `已完成：${target}`
        } else {
          outText = '{}'
        }
        return {
          candidates: [{
            content: { role: 'model', parts: [{ text: outText }] },
            finishReason: 'STOP',
            ...(hasSearch ? { groundingMetadata: { webSearchQueries: ['云洲仪器'], groundingChunks: [{ web: { uri: 'https://example.com', title: '云洲仪器' } }] } } : {}),
          }],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 80, thoughtsTokenCount: 10, cachedContentTokenCount: 120 },
        }
      },
    },
  })

  const outDir = path.join(dir, 'out')
  const engine1 = makeGeminiEngine({ client: makeClient(), concurrency: 2 })
  const res1 = await runJob({
    __engine: engine1,
    files: [{ path: src }],
    topic: '云洲仪器',
    date: '2026-12',
    background: '云洲仪器创始人访谈',
    outputDir: outDir,
    scope: ['refine'],
    verifyDepth: 'key',
    runLog: false,
  })

  assert.equal(res1.error, undefined)
  assert.equal(res1.refined.length, 1)
  assert.equal(res1.auditFailed.length, 0)
  assert.equal(res1.audit.status, 'ok')
  assert.equal(calls.every((c) => !c.hasFileTools), true, 'Scout/Verify/Dedup/Refine/Metadata ALL ran in 1-turn Direct Fast-Path with zero Read/Write loops!')
  assert.ok(calls.some((c) => c.hasSearch), 'Verify used native Google Search Grounding')
  assert.equal(fs.existsSync(path.join(outDir, '.refiner-checkpoint.json')), true)

  // Run 2: --resume with same input and scope=['refine'] → 0 Scout, 0 Refine calls!
  const callsBeforeRun2 = calls.length
  const engine2 = makeGeminiEngine({ client: makeClient(), concurrency: 2 })
  const res2 = await runJob({
    __engine: engine2,
    files: [{ path: src }],
    topic: '云洲仪器',
    date: '2026-12',
    background: '云洲仪器创始人访谈',
    outputDir: outDir,
    scope: ['refine'],
    verifyDepth: 'none',
    resume: true,
    runLog: false,
  })
  assert.deepEqual(res2.resumed.scoutReused, ['访谈A'])
  assert.deepEqual(res2.resumed.refinedReused, ['访谈A'])
  assert.equal(calls.length, callsBeforeRun2, 'Resume skipped both Scout and Refine completely')

  // Run 3: --resume with derivatives-only scope=['summary'] (no 'refine' in scope!)
  const engine3 = makeGeminiEngine({ client: makeClient(), concurrency: 2 })
  const res3 = await runJob({
    __engine: engine3,
    files: [{ path: src }],
    topic: '云洲仪器',
    date: '2026-12',
    background: '云洲仪器创始人访谈',
    outputDir: outDir,
    scope: ['summary'],
    verifyDepth: 'none',
    resume: true,
    runLog: false,
  })
  assert.equal(res3.error, undefined)
  assert.ok(res3.summary, 'Summary generated directly from audited checkpoint without re-refining')
  assert.equal(fs.existsSync(path.join(outDir, '云洲仪器访谈总结.md')), true)

  // Run 4: Modifying source file invalidates checkpoint (fail-closed)
  fs.appendFileSync(src, '\n沈其安 01:30\n另外我们新增了欧洲认证计划。\n', 'utf8')
  const callsBeforeRun4 = calls.length
  const engine4 = makeGeminiEngine({ client: makeClient(), concurrency: 2 })
  const res4 = await runJob({
    __engine: engine4,
    files: [{ path: src }],
    topic: '云洲仪器',
    date: '2026-12',
    background: '云洲仪器创始人访谈',
    outputDir: outDir,
    scope: ['refine'],
    verifyDepth: 'none',
    resume: true,
    runLog: false,
  })
  assert.deepEqual(res4.resumed.scoutReused, [])
  assert.deepEqual(res4.resumed.refinedReused, [])
  assert.ok(calls.length > callsBeforeRun4, 'Modified source triggered fresh Scout + Refine')
})

test('Audio files are transcribed natively on Gemini and fail clearly on engines without transcribeMedia', async () => {
  const dir = tmpdir('lpr-audio-')
  const audio = path.join(dir, 'call.m4a')
  fs.writeFileSync(audio, Buffer.from('fake-audio'))

  await assert.rejects(
    runJob({
      __engine: { provider: 'deepseek', agent: async () => null, parallel: async () => [], pipeline: async () => [], phase() {}, log() {}, usage: () => ({ input: 0, output: 0, agents: 0 }) },
      files: [{ path: audio }],
      topic: '音频测试',
      outputDir: path.join(dir, 'out-ds'),
      scope: ['refine'],
      runLog: false,
    }),
    (err) => err instanceof JobConfigError && /Gemini/.test(err.message),
  )

  // Now drive the exact same .m4a file through Gemini multimodal engine end-to-end
  let mediaCalls = 0
  const gemClient = {
    models: {
      generateContent: async (params) => {
        const parts = params.contents?.[0]?.parts || []
        const hasMedia = parts.some((p) => p.inlineData)
        const sysText = params.config?.systemInstruction || ''
        const userText = parts.find((p) => p.text)?.text || ''
        const isJson = params.config?.responseMimeType === 'application/json'
        let text = '{}'
        if (hasMedia) {
          mediaCalls += 1
          text = '说话人 1 00:01\n请问今年研发人数和营收分别是多少？\n\n说话人 2 00:08\n今年研发有 50 人，营收大概 8000 万元。\n'
        } else if (isJson && sysText.includes('侦察')) {
          text = JSON.stringify({
            speakers: [
              { label: '说话人 1', role: '记者', output_label: '记者', output_label_confidence: 'high', sample: '说话人 1 00:01' },
              { label: '说话人 2', role: '受访者', output_label: '受访者', output_label_confidence: 'medium', sample: '说话人 2 00:08' },
            ],
            people: [], brands: [], terms: [], errors: [], themes: ['营收'],
            has_existing_headings: false,
            ending_anchor: { line: 4, text: '今年研发有 50 人，营收大概 8000 万元。' },
            special_notes: [],
          })
        } else if (isJson && sysText.includes('目录身份定稿')) {
          text = JSON.stringify({ confidence: 'low', speaker_assignments: [], evidence: '匿名样本' })
        } else if (sysText.includes('LRB_TURN_CONTRACT v2')) {
          const m = userText.match(/<结构化输入草稿>\n([\s\S]*?)\n<\/结构化输入草稿>/)
          text = m[1].replace('<!-- LRB_OUTPUT_BLOCK sources=T000001 disposition=keep -->', '## 研发与营收\n\n<!-- LRB_OUTPUT_BLOCK sources=T000001 disposition=keep -->')
        }
        return {
          candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, cachedContentTokenCount: 20 },
        }
      },
    },
  }
  const gemEngine = makeGeminiEngine({ client: gemClient, concurrency: 2 })
  const res = await runJob({
    __engine: gemEngine,
    files: [{ path: audio }],
    topic: '音频测试',
    outputDir: path.join(dir, 'out-gem'),
    scope: ['refine'],
    verifyDepth: 'none',
    runLog: false,
  })
  assert.equal(mediaCalls, 1, 'Gemini transcribed .m4a natively')
  assert.equal(res.error, undefined)
  assert.equal(res.refined.length, 1)
  assert.equal(res.auditFailed.length, 0)
  const refinedText = fs.readFileSync(res.refined[0].outPath, 'utf8')
  assert.match(refinedText, /8000 万元/)
})

test('CLI flags (--provider, --profile, --resume, --no-direct) and Web UI Gemini/repair fixes are wired', async () => {
  const args = parseArgs([
    '--provider', 'gemini',
    '--profile', 'flagship',
    '--resume',
    '--no-direct',
    '--files', '/tmp/a.m4a',
    '--topic', 'T',
  ])
  const params = buildRunParams(args, { env: { HOME: '/tmp', GEMINI_API_KEY: 'g-123' } })
  assert.equal(params.provider, 'gemini')
  assert.equal(params.geminiProfile, 'flagship')
  assert.equal(params.geminiKey, 'g-123')
  assert.equal(params.resume, true)
  assert.equal(params.directMode, false)
  assert.match(HELP_TEXT, /--provider/)
  assert.match(HELP_TEXT, /--resume/)
  assert.doesNotMatch(HELP_TEXT, /--models/)

  const server = createAppServer({ token: 'tok' })
  const req = Readable.from([])
  Object.assign(req, { method: 'GET', url: '/', headers: { host: '127.0.0.1:8765' } })
  const chunks = []
  const res = new Writable({ write(c, _e, cb) { chunks.push(Buffer.from(c)); cb() } })
  res.writeHead = () => res
  await server.listeners('request')[0](req, res)
  const html = Buffer.concat(chunks).toString('utf8')
  assert.match(html, /id="provider"/)
  assert.match(html, /id="geminiKey"/)
  assert.match(html, /id="geminiProfile"/)
  assert.match(html, /id="resume"/)
  assert.match(html, /\.m4a/)
  assert.match(html, /outcomeLabel/)
})
