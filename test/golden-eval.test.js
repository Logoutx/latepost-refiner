import test from 'node:test'
import assert from 'node:assert/strict'
import { GOLDEN_FIXTURES } from '../eval/golden-fixtures.js'
import { scoreGoldenAll, scoreGoldenOne } from '../eval/golden-score.js'
import { fixturesFor } from '../eval/produce.mjs'

test('golden scorer passes when required properties are present and forbidden text is absent', () => {
  const fx = { id: 'x', title: 'fixture', mustContain: ['吴捷'], mustNotContain: ['吴杰'] }
  assert.deepEqual(scoreGoldenOne(fx, '吴捷负责渠道运营。'), {
    id: 'x',
    title: 'fixture',
    mustContain: 1,
    containOk: 1,
    mustNotContain: 1,
    forbiddenOk: 1,
    missing: [],
    forbiddenPresent: [],
    pass: true,
  })
})

test('golden scorer reports missing and forbidden properties', () => {
  const fx = { id: 'x', title: 'fixture', mustContain: ['吴捷'], mustNotContain: ['吴杰'] }
  const row = scoreGoldenOne(fx, '吴杰负责渠道运营。')
  assert.equal(row.pass, false)
  assert.deepEqual(row.missing, ['吴捷'])
  assert.deepEqual(row.forbiddenPresent, ['吴杰'])
})

test('golden fixture set covers the high-risk transcript behaviors', () => {
  const ids = GOLDEN_FIXTURES.map((fx) => fx.id)
  assert.deepEqual(ids, ['spell-name', 'ending-anchor', 'speaker-labels', 'facts-and-typeset', 'protected-stance'])
})

test('scoreGoldenAll aggregates fixture failures', () => {
  const outputs = Object.fromEntries(GOLDEN_FIXTURES.map((fx) => [fx.id, `${(fx.mustContain || []).join(' ')} clean`]))
  const result = scoreGoldenAll(GOLDEN_FIXTURES, outputs)

  assert.equal(result.mustContain, GOLDEN_FIXTURES.reduce((n, fx) => n + fx.mustContain.length, 0))
  assert.equal(result.contain_rate, 1)
  assert.equal(result.failures.length, 0)
})

test('produce.mjs fixturesFor strips golden grading rubrics and golden fixtures catch label rewrites while allowing natural 80% 的用户', () => {
  const blind = fixturesFor('golden')
  assert.equal(blind.length, GOLDEN_FIXTURES.length)
  for (const item of blind) {
    assert.deepEqual(Object.keys(item).sort(), ['id', 'input'])
  }

  const spk = GOLDEN_FIXTURES.find((f) => f.id === 'speaker-labels')
  assert.equal(scoreGoldenOne(spk, '记者：你怎么看新品？\n受访者：我觉得新品先小范围试。\n记者：为什么？\n受访者：因为渠道反馈还没跑完。').pass, false)
  assert.equal(scoreGoldenOne(spk, 'Q：你怎么看新品？\nA：我觉得新品先小范围试。\nQ：为什么？\nA：因为渠道反馈还没跑完。').pass, true)

  const facts = GOLDEN_FIXTURES.find((f) => f.id === 'facts-and-typeset')
  assert.equal(scoreGoldenOne(facts, '受访者：我们有 16 个部门，覆盖 80% 用户，内部试过 GPT-4，也看过 60-70B 的大模型。').pass, true)
  assert.equal(scoreGoldenOne(facts, '受访者：我们有 16 个部门，覆盖 80% 的用户，内部试过 GPT-4，也看过 60-70B 的大模型。').pass, true)
  assert.equal(scoreGoldenOne(facts, '受访者：我们有 16 个部门，覆盖 80%用户，内部试过 GPT-4，也看过 60-70B 的大模型。').pass, false)
})
