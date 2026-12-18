import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  GEMINI_NATIVE_MODEL_PROFILE,
  prepareNativeRun,
  afterScout,
  afterVerify,
  afterRefine,
  deliverPrompts,
  afterDeliver,
  auditNativeResult,
  writeNativeArtifacts,
} from '../gemini-skill/latepost-refiner/scripts/gemini-native.mjs'

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-native-'))
}

test('gemini-native end-to-end deterministic workflow with SRT normalization, contested verification, and artifacts', () => {
  const dir = tmpdir()
  const outDir = path.join(dir, 'out')
  const srt = path.join(dir, '2026-12-01_示例访谈.srt')
  fs.writeFileSync(srt, [
    '1',
    '00:00:01,000 --> 00:00:05,000',
    'Speaker 1: 请介绍一下云洲仪器在 2026 年的业务进展和团队规模。',
    '',
    '2',
    '00:00:06,000 --> 00:00:14,000',
    'Speaker 2: 我们云洲仪器今年研发团队扩展到 80 人，营收达到 1.5 亿元，产品叫 K Frame 系统。',
    '',
  ].join('\n'), 'utf8')

  const argsInput = {
    topic: '云洲仪器',
    date: '2026-12',
    background: '云洲仪器访谈',
    outputDir: outDir,
    scope: ['refine', 'summary'],
    verifyDepth: 'key',
    files: [{ path: srt, label: '访谈1' }],
  }

  // 1. Prepare
  const prep = prepareNativeRun(argsInput)
  assert.equal(prep.prompts.length, 1)
  assert.equal(prep.prompts[0].stage, 'scout')
  assert.equal(prep.prompts[0].model, GEMINI_NATIVE_MODEL_PROFILE.scout.model)
  assert.equal(prep.prompts[0].model, 'gemini-4-hydrogen')
  assert.equal(prep.prompts[0].antigravity_model, 'flash')
  assert.equal(GEMINI_NATIVE_MODEL_PROFILE.timeline.antigravity_model, 'inherit')

  const normArgs = JSON.parse(fs.readFileSync(prep.argsPath, 'utf8'))
  assert.equal(normArgs.files[0].sourceKind, 'srt')

  // 2. After scout
  const scoutOut = afterScout(normArgs, {
    访谈1: {
      speakers: [
        { label: '发言人 1', role: '记者', output_label: '记者', output_label_confidence: 'high', sample: '发言人 1 00:00:01' },
        { label: '发言人 2', role: '受访者', output_label: '受访者', output_label_confidence: 'medium', sample: '发言人 2 00:00:06' },
      ],
      people: [],
      brands: [
        { canonical: '云洲仪器', variants: [], hint: '受访公司' },
        { canonical: 'K Frame', variants: [], suspect_asr: true, hint: '疑似产品名' },
      ],
      terms: [],
      errors: [],
      themes: ['业务进展'],
      has_existing_headings: false,
      ending_anchor: { line: 4, text: '我们云洲仪器今年研发团队扩展到 80 人，营收达到 1.5 亿元，产品叫 K Frame 系统。' },
      special_notes: [],
    },
  })
  assert.ok(scoutOut.verifyPrompts.length >= 1)
  const stateAfterScout = JSON.parse(fs.readFileSync(scoutOut.statePath, 'utf8'))

  // 3. After verify (with contested two-key verdict)
  const verOut = afterVerify(
    normArgs,
    stateAfterScout,
    {
      resolved: [{ query: '云洲仪器', canonical: '云洲仪器', identity: '水质监测公司', source: 'example.com 官网', two_key: true }],
      unresolved: [],
      contested: [{ query: 'K Frame', literal: 'K Frame', literal_tier: '分销站', correction: 'Keyframe', correction_tier: '官网', note: '搭便车反转待确认' }],
    },
    { suspects: [] },
  )
  assert.equal(fs.existsSync(verOut.glossaryPath), true)
  const glossaryText = fs.readFileSync(verOut.glossaryPath, 'utf8')
  assert.match(glossaryText, /同指两解/)
  assert.equal(verOut.refinePrompts[0].antigravity_model, 'inherit')

  // 4. Write clean refined output and run after-refine
  const refinedPath = normArgs.files[0].outPath
  fs.mkdirSync(path.dirname(refinedPath), { recursive: true })
  fs.writeFileSync(refinedPath, [
    '# 示例访谈',
    '*2026-12 · 云洲仪器 · 访谈精校稿*',
    '',
    '## 业务进展与团队规模',
    '',
    '记者：请介绍一下云洲仪器在 2026 年的业务进展和团队规模。',
    '',
    '受访者：我们云洲仪器今年研发团队扩展到 80 人，营收达到 1.5 亿元，产品叫 K Frame（音，存疑：或为 Keyframe）系统。',
    '',
  ].join('\n'), 'utf8')

  const stateAfterVerify = JSON.parse(fs.readFileSync(verOut.statePath, 'utf8'))
  const refOut = afterRefine(normArgs, stateAfterVerify, [{ label: '访谈1', path: refinedPath, headings: ['业务进展与团队规模'], key_fixes: [], open_questions: [] }])
  assert.equal(refOut.refined.length, 1)
  assert.equal(refOut.failed.length, 0)

  // 5. Deliver prompts (body gate must pass!)
  const stateAfterRefine = JSON.parse(fs.readFileSync(refOut.statePath, 'utf8'))
  const deliv = deliverPrompts(normArgs, stateAfterRefine)
  assert.equal(deliv.bodyGate.status, 'ok')
  assert.equal(deliv.prompts.length, 1)
  assert.equal(deliv.prompts[0].stage, 'summary')
  assert.equal(deliv.prompts[0].antigravity_model, 'flash')

  const summaryPath = path.join(outDir, '云洲仪器访谈总结.md')
  fs.writeFileSync(summaryPath, '# 云洲仪器访谈总结\n\n- 研发团队 80 人【访谈】，营收 1.5 亿元【访谈】。\n', 'utf8')

  // 6. After deliver + audit + artifacts
  const afterDel = afterDeliver(normArgs, stateAfterRefine, { summaryRaw: summaryPath })
  const audited = auditNativeResult(normArgs, afterDel.result)
  assert.equal(audited.auditFailed.length, 0)
  const arts = writeNativeArtifacts(normArgs, JSON.parse(fs.readFileSync(audited.resultPath, 'utf8')))
  assert.equal(fs.existsSync(arts.reviewPath), true)
  assert.equal(fs.existsSync(arts.manifestPath), true)
  const manifest = JSON.parse(fs.readFileSync(arts.manifestPath, 'utf8'))
  assert.equal(manifest.provider.name, 'gemini-subscription')
  assert.equal(manifest.quality.status, 'review_needed', 'contested two-key entity surfaces for human review without blocking')
  assert.notEqual(manifest.quality.status, 'blocked')
  assert.ok(manifest.result.openQuestions.some((q) => q.includes('同指两解')))
})
