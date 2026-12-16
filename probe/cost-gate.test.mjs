/**
 * 会话价格统计的 DeepSeek provider 门控探针。
 *
 * 2026-12-17:完整迁移到 dsh 0.3.0 后,当前会话默认走 DeepSeek 账号登录
 * (provider `deepseek-account`),价格行不显示。排查确认插件的计价门控一直
 * 只认官方 API key 路由 `deepseek-official`。本版把 `deepseek-account` 一并
 * 纳入(与官方 API 共用同一张官网人民币价目表),本探针锁定:
 * - 两条 DeepSeek 路由都能计价,金额完全一致;
 * - 其它 provider 仍然不参与计价,也不触发渲染门控;
 * - 最近一条请求是其它 provider 时 current=false(价格行隐藏),即使历史
 *   里有 DeepSeek 用量。
 *
 * 运行:node probe/cost-gate.test.mjs(在仓库根目录下)。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { transform } = await import('esbuild')
const source = readFileSync(new URL('../src/client/cost.ts', import.meta.url), 'utf8')
const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2022' })
const cost = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed += 1
    console.log(`  ✓ ${name}`)
  } catch (error) {
    console.error(`  ✗ ${name}`)
    console.error(`    ${error.message}`)
    process.exitCode = 1
  }
}

// 北京时间 2026-12-01 10:00(周二,峰时);usage 的四个桶都有非零值。
const PEAK_TIME = Date.UTC(2026, 11, 1, 2, 0)
const USAGE = { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 1_000_000 }
const empty = () => ({ version: 1, entries: {} })
const req = (provider, overrides = {}) => ({
  startSeq: 1,
  startedAt: PEAK_TIME,
  requestConfig: { provider, model: 'deepseek-flash' },
  usage: USAGE,
  ...overrides,
})

check('isDeepSeekProvider:只认两条 DeepSeek 计价路由', () => {
  assert.equal(cost.isDeepSeekProvider('deepseek-official'), true)
  assert.equal(cost.isDeepSeekProvider('deepseek-account'), true)
  assert.equal(cost.isDeepSeekProvider('openai-codex'), false)
  assert.equal(cost.isDeepSeekProvider('zai-coding-cn'), false)
  assert.equal(cost.isDeepSeekProvider(undefined), false)
  assert.deepEqual([...cost.DEEPSEEK_PROVIDERS], ['deepseek-official', 'deepseek-account'])
})

check('deepseek-account 与 deepseek-official 同样计入累计器且金额相同', () => {
  const official = cost.summarizeCost({ requests: [req('deepseek-official')] }, undefined, empty())
  const account = cost.summarizeCost({ requests: [req('deepseek-account')] }, undefined, empty())
  assert.ok(official.summary && account.summary, '两条路由都必须产出 summary')
  assert.equal(account.summary.current, true, '账号路由必须通过渲染门控')
  assert.equal(account.summary.latestModel, 'deepseek-flash')
  assert.equal(account.summary.current, official.summary.current)
  assert.equal(account.summary.total, official.summary.total, '两条路由共用同一张价目表')
  assert.ok(account.summary.total > 0)
  assert.equal(Object.keys(account.next.entries).length, 1, '账号请求必须写进累计器')
  assert.equal(account.next.entries['1'].cost, official.next.entries['1'].cost)
})

check('providerMetadata 优先:requestConfig 写 official、实际账号服务时仍按账号路由计价', () => {
  const request = req('deepseek-official', {
    providerMetadata: { provider: 'deepseek-account', model: 'deepseek-flash' },
  })
  const { summary, next } = cost.summarizeCost({ requests: [request] }, undefined, empty())
  assert.ok(summary)
  assert.equal(summary.current, true)
  assert.equal(Object.keys(next.entries).length, 1)
})

check('最近一条是其它 provider 时 current=false,但 DeepSeek 历史仍收到累计器', () => {
  const requests = [
    req('deepseek-account', { startSeq: 1, startedAt: PEAK_TIME }),
    req('openai-codex', { startSeq: 2, startedAt: PEAK_TIME + 1000, requestConfig: { provider: 'openai-codex', model: 'gpt-6.2-sol' } }),
  ]
  const { summary, next } = cost.summarizeCost({ requests }, undefined, empty())
  assert.ok(summary, '历史里有 DeepSeek 请求就应有 summary')
  assert.equal(summary.current, false, '最新请求已切走 → 价格行隐藏')
  assert.equal(Object.keys(next.entries).length, 1, '只有 DeepSeek 请求被累计')
})

check('非 DeepSeek provider 不写入累计器、也不产出 summary', () => {
  const { summary, next } = cost.summarizeCost({ requests: [req('openai-codex', { requestConfig: { provider: 'openai-codex', model: 'gpt-6.2-sol' } })] }, undefined, empty())
  assert.equal(summary, null)
  assert.deepEqual(next.entries, {})
})

console.log(`\n${process.exitCode ? 'FAIL' : 'PASS'}: ${passed}/5 项通过`)
