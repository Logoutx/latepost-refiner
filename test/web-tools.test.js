import test from 'node:test'
import assert from 'node:assert/strict'
import { makeWebRuntime, normalizeSearchQuery, canonicalWebUrl, isPublicIp, validateUrlShape, trustedDohLookup, WEB_TELEMETRY_FIELDS } from '../engines/web.js'

function headers(values = {}) {
  const map = new Map(Object.entries(values).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return { get: (k) => map.get(String(k).toLowerCase()) || null }
}
function response({ status = 200, json, text = '', headers: hs = {} } = {}) {
  return {
    status, ok: status >= 200 && status < 300, headers: headers(hs),
    json: async () => (typeof json === 'function' ? json() : json),
    text: async () => text,
  }
}
const publicDns = async () => [{ address: '8.8.8.8', family: 4 }]

test('query normalization is NFKC/trim/collapse/lower; fragments are removed from canonical URLs', () => {
  assert.equal(normalizeSearchQuery('  ＡI   Agent  '), 'ai agent')
  assert.equal(canonicalWebUrl('https://example.com/a?q=1#part'), 'https://example.com/a?q=1')
  assert.equal(canonicalWebUrl('file:///etc/passwd'), null)
  assert.equal(canonicalWebUrl('https://user:pass@example.com/'), null)
})

test('Tavily is primary when both search keys are configured', async () => {
  const calls = []
  const rt = makeWebRuntime({
    tavilyApiKey: 'tavily-secret',
    searchApiKey: 'serper-secret',
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return response({ json: { results: [{ title: '结果', url: 'https://example.com/a', content: '摘要' }] } })
    },
  })
  assert.match(await rt.search('示例查询'), /结果/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.tavily.com/search')
  assert.deepEqual(JSON.parse(calls[0].init.body), { api_key: 'tavily-secret', query: '示例查询', max_results: 5 })
})

test('Tavily failure falls back to Serper once and caches the successful query result', async () => {
  const calls = [], logs = []
  const rt = makeWebRuntime({
    tavilyApiKey: 'tavily-secret',
    searchApiKey: 'serper-secret',
    onLog: (line) => logs.push(line),
    fetchImpl: async (url) => {
      calls.push(url)
      if (url === 'https://api.tavily.com/search') return response({ status: 401 })
      return response({ json: { organic: [{ title: '后备结果', link: 'https://example.com/fallback', snippet: '摘要' }] } })
    },
  })
  assert.match(await rt.search('后备查询'), /后备结果/)
  assert.match(await rt.search(' 后备查询 '), /后备结果/)
  assert.deepEqual(calls, ['https://api.tavily.com/search', 'https://google.serper.dev/search'])
  assert.deepEqual(logs, ['搜索后备：Tavily 失败，改用 Serper'])
  assert.deepEqual(rt.telemetry(), {
    searchCalls: 2, searchAttempts: 2, searchBilled: 1, searchCacheHits: 1, searchBudgetRejected: 0, searchFailures: 0,
    fetchCalls: 0, fetchCacheHits: 0, fetchJinaAttempts: 0, fetchJinaSuccess: 0, fetchJinaTokens: 0,
    fetchJinaUsageMissing: 0, fetchDeepSeekAttempts: 0, fetchDeepSeekSuccess: 0,
    fetchLocalAttempts: 0, fetchLocalSuccess: 0, fetchFailures: 0,
  })
})

test('Serper alternate request contract, successful-empty caching, in-flight/cache dedupe, and telemetry', async () => {
  const calls = []
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    await gate
    return response({ json: { organic: [{ title: '结果', link: 'https://example.com/a#x', snippet: '摘要' }] } })
  }
  const rt = makeWebRuntime({ searchApiKey: 'serper-secret', fetchImpl, dnsLookup: publicDns })
  const p1 = rt.search('  示例   查询 ')
  const p2 = rt.search('示例 查询')
  release()
  assert.match(await p1, /结果/)
  assert.match(await p2, /结果/)
  assert.equal(calls.length, 1, 'concurrent normalized duplicate shares one HTTP request')
  assert.equal(calls[0].url, 'https://google.serper.dev/search')
  assert.equal(calls[0].init.headers['X-API-KEY'], 'serper-secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), { q: '  示例   查询 ', num: 5, gl: 'cn', hl: 'zh-cn' })
  assert.deepEqual(rt.allowedUrls(), ['https://example.com/a'])
  const t = rt.telemetry()
  assert.equal(t.searchCalls, 2)
  assert.equal(t.searchAttempts, 1)
  assert.equal(t.searchBilled, 1)
  assert.equal(t.searchCacheHits, 1)
  assert.deepEqual(Object.keys(t), [...WEB_TELEMETRY_FIELDS])

  let emptyCalls = 0
  const empty = makeWebRuntime({ searchApiKey: 'k', fetchImpl: async () => { emptyCalls++; return response({ json: { organic: [] } }) } })
  assert.equal(await empty.search('none'), '无结果')
  assert.equal(await empty.search(' NONE '), '无结果')
  assert.equal(emptyCalls, 1, 'successful empty result is cached')
})

test('Serper retries network/429/5xx once, but never retries 400/401/403', async () => {
  let n = 0
  const rt = makeWebRuntime({ searchApiKey: 'k', fetchImpl: async () => {
    n++
    if (n === 1) return response({ status: 429, headers: { 'retry-after': '0' } })
    return response({ json: { organic: [] } })
  } })
  await rt.search('retry')
  assert.equal(n, 2)
  assert.equal(rt.telemetry().searchAttempts, 2)

  let bad = 0
  const noRetry = makeWebRuntime({ searchApiKey: 'k', fetchImpl: async () => { bad++; return response({ status: 401 }) } })
  assert.match(await noRetry.search('bad key'), /HTTP 401/)
  assert.equal(bad, 1)
})

test('malformed 2xx is billed+failed and not cached; injected searchFn is budgeted/cached but not HTTP-billed', async () => {
  let malformedCalls = 0
  const malformed = makeWebRuntime({ searchApiKey: 'k', fetchImpl: async () => { malformedCalls++; return response({ json: { nope: [] } }) } })
  await malformed.search('x')
  await malformed.search('x')
  assert.equal(malformedCalls, 2, 'malformed success is never cached')
  assert.equal(malformed.telemetry().searchBilled, 2)
  assert.equal(malformed.telemetry().searchFailures, 2)

  let injectedCalls = 0
  const injected = makeWebRuntime({ searchFn: async () => { injectedCalls++; return [] }, maxSearchRequestsPerJob: 1 })
  assert.equal(await injected.search('a'), '无结果')
  assert.equal(await injected.search('A'), '无结果')
  assert.match(await injected.search('b'), /预算/)
  assert.equal(injectedCalls, 1)
  assert.equal(injected.telemetry().searchAttempts, 0)
  assert.equal(injected.telemetry().searchBilled, 0)
  assert.equal(injected.telemetry().searchBudgetRejected, 1)
})

test('budget reservation happens before concurrent unique searches', async () => {
  let calls = 0
  const rt = makeWebRuntime({ maxSearchRequestsPerJob: 1, searchFn: async () => { calls++; await new Promise((r) => setTimeout(r, 5)); return [] } })
  const [a, b] = await Promise.all([rt.search('a'), rt.search('b')])
  assert.equal(calls, 1)
  assert.ok([a, b].some((x) => /预算/.test(x)))
})

test('web_fetch requires search allow-set, uses Jina with markdown/auth, truncates and caches as untrusted content', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    if (url.includes('google.serper.dev')) return response({ json: { organic: [{ title: 'A', link: 'https://example.com/page#section', snippet: 's' }] } })
    return response({ text: '正文'.repeat(5000), headers: { 'x-usage-tokens': '1234' } })
  }
  const rt = makeWebRuntime({ searchApiKey: 's', readerApiKey: 'j', fetchImpl, dnsLookup: publicDns })
  assert.match(await rt.fetch('https://example.com/page'), /allow-set/)
  await rt.search('q')
  const first = await rt.fetch('https://example.com/page#other')
  const second = await rt.fetch('https://example.com/page')
  assert.match(first, /不可信网页内容/)
  assert.ok(first.length < 8200, 'reader body is capped near 8,000 chars plus notice')
  assert.equal(first, second)
  const jina = calls.find((x) => x.url.startsWith('https://r.jina.ai/'))
  assert.equal(jina.url, 'https://r.jina.ai/https://example.com/page')
  assert.equal(jina.init.headers.Accept, 'text/markdown')
  assert.equal(jina.init.headers.Authorization, 'Bearer j')
  const t = rt.telemetry()
  assert.equal(t.fetchCalls, 3)
  assert.equal(t.fetchCacheHits, 1)
  assert.equal(t.fetchJinaAttempts, 1)
  assert.equal(t.fetchJinaSuccess, 1)
  assert.equal(t.fetchJinaTokens, 1234)
  assert.equal(t.fetchJinaUsageMissing, 0)
})

test('Jina failure falls back once to local fetch; failures are not cached', async () => {
  let local = 0
  const rt = makeWebRuntime({
    searchFn: async () => [{ title: 'A', url: 'https://example.com/a', snippet: '' }],
    fetchImpl: async () => response({ status: 503 }), dnsLookup: publicDns,
    localFetchFn: async () => { local++; return '本地正文' },
  })
  await rt.search('q')
  assert.match(await rt.fetch('https://example.com/a'), /本地正文/)
  assert.equal(local, 1)
  const t = rt.telemetry()
  assert.equal(t.fetchJinaAttempts, 1)
  assert.equal(t.fetchLocalAttempts, 1)
  assert.equal(t.fetchLocalSuccess, 1)

  let empty = 0
  const broken = makeWebRuntime({ searchFn: async () => [{ title: 'A', url: 'https://example.com/a', snippet: '' }], fetchImpl: async () => response({ status: 500 }), dnsLookup: publicDns, localFetchFn: async () => { empty++; return '' } })
  await broken.search('q')
  await broken.fetch('https://example.com/a')
  await broken.fetch('https://example.com/a')
  assert.equal(empty, 2, 'failed fetch is not cached')
})

test('Jina HTTP-200 wrapper for an origin error falls back instead of becoming model content', async () => {
  let local = 0
  const rt = makeWebRuntime({
    searchFn: async () => [{ title: 'missing', url: 'https://example.com/missing', snippet: '' }],
    fetchImpl: async () => response({ text: [
      'Title:',
      '',
      'URL Source: https://example.com/missing',
      '',
      'Warning: Target URL returned error 404: Not Found',
      '',
      'Markdown Content:',
    ].join('\n'), headers: { 'x-usage-tokens': '77' } }),
    dnsLookup: publicDns,
    localFetchFn: async () => { local++; return '本地正文' },
  })
  await rt.search('missing')
  assert.match(await rt.fetch('https://example.com/missing'), /本地正文/)
  assert.equal(local, 1)
  assert.deepEqual(rt.telemetry(), {
    searchCalls: 1,
    searchAttempts: 0,
    searchBilled: 0,
    searchCacheHits: 0,
    searchBudgetRejected: 0,
    searchFailures: 0,
    fetchCalls: 1,
    fetchCacheHits: 0,
    fetchJinaAttempts: 1,
    fetchJinaSuccess: 0,
    fetchJinaTokens: 77,
    fetchJinaUsageMissing: 0,
    fetchDeepSeekAttempts: 0,
    fetchDeepSeekSuccess: 0,
    fetchLocalAttempts: 1,
    fetchLocalSuccess: 1,
    fetchFailures: 0,
  })
})

test('Jina 2xx without a valid usage header is visible as an accounting gap', async () => {
  const rt = makeWebRuntime({
    searchFn: async () => [{ title: 'A', url: 'https://example.com/a', snippet: '' }],
    fetchImpl: async () => response({ text: 'Reader 正文', headers: { 'x-usage-tokens': 'unknown' } }),
    dnsLookup: publicDns,
  })
  await rt.search('q')
  assert.match(await rt.fetch('https://example.com/a'), /Reader 正文/)
  const t = rt.telemetry()
  assert.equal(t.fetchJinaSuccess, 1)
  assert.equal(t.fetchJinaTokens, 0)
  assert.equal(t.fetchJinaUsageMissing, 1)
})

test('Clash fake-IP DNS uses trusted DoH for SSRF validation without allowing reserved addresses', async () => {
  let dohCalls = 0
  let jinaCalls = 0
  const rt = makeWebRuntime({
    searchFn: async () => [{ title: 'A', url: 'https://example.com/a', snippet: '' }],
    dnsLookup: async () => [{ address: '198.18.0.42', family: 4 }],
    dohLookup: async (host) => {
      dohCalls++
      assert.equal(host, 'example.com')
      return [{ address: '93.184.216.34', family: 4 }]
    },
    fetchImpl: async (url) => {
      jinaCalls++
      assert.equal(url, 'https://r.jina.ai/https://example.com/a')
      return response({ text: 'Reader 正文' })
    },
  })
  await rt.search('q')
  assert.match(await rt.fetch('https://example.com/a'), /Reader 正文/)
  assert.equal(dohCalls, 1)
  assert.equal(jinaCalls, 1)
  assert.equal(rt.telemetry().fetchJinaSuccess, 1)

  const blocked = makeWebRuntime({
    searchFn: async () => [{ title: 'A', url: 'https://example.com/a', snippet: '' }],
    dnsLookup: async () => [{ address: '198.18.0.43', family: 4 }],
    dohLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    fetchImpl: async () => { throw new Error('Jina must not run') },
  })
  await blocked.search('q')
  assert.match(await blocked.fetch('https://example.com/a'), /DNS|公网/)
  assert.equal(blocked.telemetry().fetchJinaAttempts, 0)
})

test('trusted DoH request returns only A/AAAA addresses and rejects malformed answers', async () => {
  const calls = []
  const rows = await trustedDohLookup('example.com', async (url, init) => {
    calls.push({ url, init })
    const type = new URL(url).searchParams.get('type')
    return response({ json: type === 'A'
      ? { Status: 0, Answer: [{ type: 5, data: 'alias.example.' }, { type: 1, data: '93.184.216.34' }] }
      : { Status: 0, Answer: [{ type: 28, data: '2606:2800:220:1:248:1893:25c8:1946' }] } })
  })
  assert.deepEqual(rows, [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ])
  assert.equal(calls.length, 2)
  assert.ok(calls.every((x) => x.init.headers.Accept === 'application/dns-json'))
  await assert.rejects(
    () => trustedDohLookup('example.com', async () => response({ json: { Status: 0, Answer: [{ type: 1, data: 'not-an-ip' }] } })),
    /有效公网地址|地址/,
  )
})

test('SSRF guards reject credentials, local names, private/reserved literals, and DNS rebinding targets', async () => {
  assert.throws(() => validateUrlShape('https://u:p@example.com/a'), /账号|http/)
  assert.throws(() => validateUrlShape('http://localhost/a'), /本地/)
  assert.throws(() => validateUrlShape('http://svc.internal/a'), /内部/)
  assert.throws(() => validateUrlShape('http://[::1]/a'), /私有|环回|保留/)
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.0.2.1', '::1', 'fc00::1']) assert.equal(isPublicIp(ip), false, ip)
  assert.equal(isPublicIp('8.8.8.8'), true)
  assert.equal(isPublicIp('2606:4700:4700::1111'), true)

  let dohCalls = 0
  const rt = makeWebRuntime({ searchFn: async () => [{ title: 'bad', url: 'https://evil.example/a', snippet: '' }], dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }], dohLookup: async () => { dohCalls++; return publicDns() }, fetchImpl: async () => response({ text: 'should not run' }) })
  await rt.search('q')
  assert.match(await rt.fetch('https://evil.example/a'), /DNS|公网/)
  assert.equal(dohCalls, 0, 'only Clash 198.18/15 may use DoH; ordinary private DNS stays blocked')
  assert.equal(rt.telemetry().fetchJinaAttempts, 0, 'private DNS is rejected before Jina can launder it')
})

test('DeepSeek Search API serves as zero-extra-key default, prefers summary, skips billing on empty results, and retries 408/429', async () => {
  const calls = []
  let attempt = 0
  const rt = makeWebRuntime({
    deepseekApiKey: 'ds-secret',
    searchK: 4,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      const body = JSON.parse(init.body)
      if (body.query === '空结果') return response({ json: { results: [] } })
      attempt += 1
      if (attempt === 1) return response({ status: 408 })
      return response({
        json: {
          results: [
            { title: '公司公告', url: 'https://example.com/news#top', snippet: '短摘要', summary: '面向模型的完整摘要', rerank_score: 2.6, authority: 3 },
          ],
        },
      })
    },
  })
  const out = await rt.search('示例公司')
  assert.match(out, /面向模型的完整摘要/)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/search')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ds-secret')
  assert.deepEqual(JSON.parse(calls[0].init.body), { query: '示例公司', count: 4 })
  assert.deepEqual(rt.allowedUrls(), ['https://example.com/news'])
  assert.equal(rt.telemetry().searchAttempts, 2)
  assert.equal(rt.telemetry().searchBilled, 1)

  assert.equal(await rt.search('空结果'), '无结果')
  assert.equal(await rt.search(' 空结果 '), '无结果')
  assert.equal(rt.telemetry().searchBilled, 1, 'empty DeepSeek Search results are not billed')
  assert.equal(rt.telemetry().searchCacheHits, 1)
})

test('Search fallback chain runs Tavily → Serper → DeepSeek Search', async () => {
  const urls = [], logs = []
  const rt = makeWebRuntime({
    tavilyApiKey: 't',
    searchApiKey: 's',
    deepseekApiKey: 'd',
    onLog: (line) => logs.push(line),
    fetchImpl: async (url) => {
      urls.push(url)
      if (url.includes('tavily')) return response({ status: 401 })
      if (url.includes('serper')) return response({ status: 403 })
      return response({ json: { results: [{ title: 'DS 兜底', url: 'https://example.com/ds', snippet: '命中' }] } })
    },
  })
  assert.match(await rt.search('兜底'), /DS 兜底/)
  assert.deepEqual(urls, [
    'https://api.tavily.com/search',
    'https://google.serper.dev/search',
    'https://api.deepseek.com/v1/tools/search',
  ])
  assert.deepEqual(logs, [
    '搜索后备：Tavily 失败，改用 Serper',
    '搜索后备：Serper 失败，改用 DeepSeek Search',
  ])
})

test('DeepSeek Fetch API is preferred when readerApiKey is absent, falls back to Jina, yields to explicit Jina key, and obeys SSRF', async () => {
  const calls = []
  const rt = makeWebRuntime({
    deepseekApiKey: 'ds-secret',
    searchFn: async () => [{ title: 'A', url: 'https://example.com/doc', snippet: 's' }],
    dnsLookup: publicDns,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return response({ json: { title: '文档标题', content: '第一段正文' } })
    },
  })
  await rt.search('q')
  const fetched = await rt.fetch('https://example.com/doc')
  assert.match(fetched, /不可信网页内容/)
  assert.match(fetched, /# 文档标题\n\n第一段正文/)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/fetch')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ds-secret')
  assert.equal(rt.telemetry().fetchDeepSeekAttempts, 1)
  assert.equal(rt.telemetry().fetchDeepSeekSuccess, 1)
  assert.equal(rt.telemetry().fetchJinaAttempts, 0)

  const order = []
  const explicitJina = makeWebRuntime({
    deepseekApiKey: 'ds-secret',
    readerApiKey: 'jina-secret',
    searchFn: async () => [{ title: 'A', url: 'https://example.com/doc', snippet: 's' }],
    dnsLookup: publicDns,
    fetchImpl: async (url) => {
      order.push(url)
      if (url.startsWith('https://r.jina.ai/')) return response({ status: 503 })
      return response({ json: { title: '', content: '# 已有标题\n正文' } })
    },
  })
  await explicitJina.search('q')
  assert.match(await explicitJina.fetch('https://example.com/doc'), /# 已有标题/)
  assert.deepEqual(order, ['https://r.jina.ai/https://example.com/doc', 'https://api.deepseek.com/v1/tools/fetch'])

  const ssrf = makeWebRuntime({
    deepseekApiKey: 'ds-secret',
    searchFn: async () => [{ title: 'bad', url: 'https://evil.example/a', snippet: '' }],
    dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    fetchImpl: async () => { throw new Error('DeepSeek Fetch must not run on private DNS') },
  })
  await ssrf.search('q')
  assert.match(await ssrf.fetch('https://evil.example/a'), /DNS|公网/)
  assert.equal(ssrf.telemetry().fetchDeepSeekAttempts, 0)
})
