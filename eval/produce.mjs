// Produces eval result JSON with the Universal engine (Gemini or DeepSeek). This is intentionally optional:
// local/CI scorer tests are deterministic, while this script spends model tokens.
//
// Usage:
//   GEMINI_API_KEY=... node eval/produce.mjs --provider gemini --suite golden --out /tmp/golden.json
//   DEEPSEEK_API_KEY=... node eval/produce.mjs --provider deepseek --suite filler --out /tmp/filler.json
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RULES } from '../core/spec.js'
import { selectEngine } from '../universal/jobs.js'
import { FIXTURES } from './fixtures.js'
import { GOLDEN_FIXTURES } from './golden-fixtures.js'

const __filename = fileURLToPath(import.meta.url)

function parseArgs(argv) {
  const out = { provider: undefined, profile: 'balanced', suite: 'golden', model: 'opus', out: '' }
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]
    if (tok === '--provider') out.provider = argv[++i]
    else if (tok === '--profile') out.profile = argv[++i]
    else if (tok === '--suite') out.suite = argv[++i]
    else if (tok === '--model') out.model = argv[++i]
    else if (tok === '--out') out.out = argv[++i]
  }
  return out
}

export function fixturesFor(suite) {
  if (suite === 'filler') return FIXTURES.map(({ id, input }) => ({ id, input }))
  // Never pass mustContain / mustNotContain (the grading rubric) to the model under evaluation.
  if (suite === 'golden') return GOLDEN_FIXTURES.map(({ id, input }) => ({ id, input }))
  throw new Error(`unknown suite: ${suite}`)
}

export function promptFor(suite, fixtures) {
  return `你是访谈转录精校评测 runner。请按下面的精校规范处理每个 fixture 的 input，返回 JSON 对象 outputs，其中 key 是 fixture id，value 是精校后的文本。

不要解释，不要输出 markdown。不要合并不同 fixture。每个输出都应保持对话体，不要摘要。

【精校规范】
${RULES}

【评测重点】
${suite === 'golden'
    ? '这些是 golden property fixtures：必须保留事实、说话立场、结尾锚点、发言人结构；必须折叠纯拼字确认；必须按中文数字/空格规则规范化。'
    : '这些是 filler-removal fixtures：删除纯垫词，但保留会改变含义的保护词。'}

【fixtures】
${JSON.stringify(fixtures, null, 2)}`
}

const isMain = (() => {
  if (!process.argv[1]) return false
  try { return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename) } catch { return path.resolve(process.argv[1]) === path.resolve(__filename) }
})()

if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (!args.out) { console.error('usage: node eval/produce.mjs --suite golden|filler --out <results.json> [--provider gemini|deepseek] [--profile balanced|flagship|lite] [--model opus]'); process.exit(2) }

  const fixtures = fixturesFor(args.suite)
  const schema = {
    type: 'object',
    properties: {
      outputs: {
        type: 'object',
        additionalProperties: { type: 'string' },
      },
    },
  }

  const sel = selectEngine({ provider: args.provider, geminiProfile: args.profile, concurrency: 1 })
  const callFn = typeof sel.engine.structured === 'function' ? sel.engine.structured : sel.engine.agent
  const result = await callFn(promptFor(args.suite, fixtures), { label: `eval:${args.suite}`, model: args.model, schema })
  const outputs = result && result.outputs ? result.outputs : result
  if (!outputs || typeof outputs !== 'object') throw new Error('eval model did not return an outputs object')

  fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })
  fs.writeFileSync(args.out, `${JSON.stringify(outputs, null, 2)}\n`, 'utf8')
  console.error(`wrote ${args.suite} eval outputs to ${args.out}`)
}
