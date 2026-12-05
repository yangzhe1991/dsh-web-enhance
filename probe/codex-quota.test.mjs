/**
 * Codex 宿主源码探针,直接运行:node probe/codex-quota.test.mjs。
 * 不依赖 lib,不执行构建;所有时间和网络均为本地假实现。
 * fixture 来自 2026-12-05 的真实 HTTP 200 应答,只保留套餐/额度/时间;
 * user_id、account_id、email、credits 等均未落盘,测试凭据全为假值。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { loadSourceModule } from './source-loader.mjs'

const real = JSON.parse(readFileSync(new URL('./fixtures/codex-quota-real.json', import.meta.url), 'utf8'))
const glmReal = JSON.parse(readFileSync(new URL('./fixtures/glm-quota-real.json', import.meta.url), 'utf8'))
const pure = loadSourceModule(new URL('../src/codex-quota.ts', import.meta.url))
const { installCodexQuota } = loadSourceModule(new URL('../src/codex-quota-host.ts', import.meta.url))
const START = 1796468463000
const SECRET = 'synthetic-access-token-must-not-leak'
const ACCOUNT = 'synthetic-account-must-not-leak'
const grant = (accountId = ACCOUNT) => ({ kind: 'grant', payload: { type: 'oauth', access: SECRET, accountId, expires: START + 86400000 } })
const full = (used = 18) => ({
  plan_type: 'pro',
  rate_limit: {
    primary_window: { limit_window_seconds: 18000, used_percent: used, reset_at: START / 1000 + 7200 },
    secondary_window: { limit_window_seconds: 604800, used_percent: 35, reset_at: START / 1000 + 600401 },
  },
})

/** 只推进 Promise 微任务,不真实 sleep、不启动后台任务。 */
async function settle() { for (let i = 0; i < 30; i += 1) await Promise.resolve() }
function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** 假时钟记录未释放定时器,保证异常/取消/卸载后没有后台轮询泄漏。 */
class Clock {
  now = START
  nextId = 1
  tasks = new Map()
  set(fn, ms, interval) {
    const id = this.nextId++
    this.tasks.set(id, { fn, at: this.now + ms, ms, interval })
    return id
  }
  async advance(ms) {
    const end = this.now + ms
    for (let count = 0; count < 1000; count += 1) {
      const next = [...this.tasks].filter(([, task]) => task.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
      if (!next) { this.now = end; await settle(); return }
      const [id, task] = next
      this.now = task.at
      if (task.interval) task.at += task.ms
      else this.tasks.delete(id)
      task.fn()
      await settle()
    }
    throw new Error('假时钟出现无界循环')
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log(`  ✓ ${name}`)
}

function harness(clock, { record = grant(), response = full(), apply = installCodexQuota, config = {}, late = [] } = {}) {
  const listeners = new Map()
  const disposers = []
  const injections = []
  const h = { record, response, warnings: [], updates: [], fetches: [], writesFail: 0, readsFail: false }
  const settings = {
    async update(ns, patch, expectedRevision) {
      assert.equal(this, settings, 'settings 必须是生产语义的同一个服务引用')
      if (h.beforeWrite) await h.beforeWrite(patch)
      if (h.writesFail > 0) { h.writesFail -= 1; throw new Error(SECRET) }
      h.updates.push({ ns, patch, expectedRevision })
    },
    configure() {},
  }
  const credentials = {
    async readRecord(key) {
      assert.equal(this, credentials)
      assert.equal(key, 'llm-pi-ai/openai-codex')
      if (h.readsFail) throw new Error(SECRET)
      return h.record
    },
    async resolve(ref) { return ref === 'ZAI_CODING_CN_API_KEY' ? { value: 'synthetic-glm-key' } : undefined },
  }
  const ctx = {
    logger: { warn(message) { h.warnings.push(String(message)) } },
    fiber: { id: 'codex-probe' },
    on(event, listener, options) {
      assert.equal(options?.global, true)
      const rows = listeners.get(event) ?? []
      rows.push(listener)
      listeners.set(event, rows)
    },
    effect(setup) { const dispose = setup(); if (dispose) disposers.push(dispose) },
    inject(services, callback) {
      const invoke = () => callback(new Proxy({ settings, credentials }, {
        get(target, key) {
          if (!services.includes(key)) throw new Error(`未声明的 scope 服务 ${String(key)}`)
          return target[key]
        },
      }))
      injections.push({ services, invoke })
      if (!services.some((service) => late.includes(service))) invoke()
    },
  }
  h.fetcher = async () => ({ ok: true, status: 200, async json() { return h.response } })
  globalThis.fetch = async (url, init) => {
    h.fetches.push({ url, init })
    return h.fetcher(url, init)
  }
  apply(ctx, config)
  h.start = (provider = 'openai-codex', next = () => (async function* () { yield { type: 'text-delta', text: 'same reference' }; yield { type: 'finish' } })()) => {
    const options = { provider, model: provider === 'zai-coding-cn' ? 'glm-5' : 'gpt-6.1-sol' }
    return (listeners.get('llm/stream') ?? []).reduceRight((downstream, listener) => () => listener(options, downstream), next)()
  }
  h.emit = (key = 'llm-pi-ai/openai-codex') => { for (const listener of listeners.get('credentials/record-updated') ?? []) listener(key) }
  h.ready = (service) => { for (const row of injections.filter((row) => row.services.includes(service))) row.invoke() }
  h.dispose = () => disposers.forEach((dispose) => dispose())
  h.latest = () => h.updates.filter((row) => Object.hasOwn(row.patch, 'codexQuota')).at(-1)?.patch.codexQuota
  h.noSecrets = () => {
    const publicText = JSON.stringify({ updates: h.updates, warnings: h.warnings })
    assert.ok(!publicText.includes(SECRET), 'token 不得进入公开载荷或日志')
    assert.ok(!publicText.includes(ACCOUNT), 'accountId 不得进入公开载荷或日志')
  }
  return h
}

const original = { now: Date.now, fetch: globalThis.fetch, setTimeout, clearTimeout, setInterval, clearInterval }
let clock
function resetClock() {
  clock = new Clock()
  Date.now = () => clock.now
  globalThis.setTimeout = (fn, ms) => clock.set(fn, ms, false)
  globalThis.setInterval = (fn, ms) => clock.set(fn, ms, true)
  globalThis.clearTimeout = globalThis.clearInterval = (id) => clock.tasks.delete(id)
}

try {
  await test('真实应答:primary 是周窗口,不能错标 5h;未返回窗口不补零', () => {
    const payload = pure.normalizeCodexQuota(real, START)
    assert.deepEqual(payload, { version: 1, fetchedAt: START, planType: 'prolite', windows: [{ kind: 'week', windowMs: 604800000, usedPercent: 3, resetMs: 1797068863000 }] })
    assert.equal(payload.windows.some((window) => window.kind === 'short'), false)
  })
  await test('真实fixture贯穿宿主归一化、settings字段和客户端校验/展示契约', () => {
    const fmt = loadSourceModule(new URL('../src/client/codex-quota-format.ts', import.meta.url))
    const hostPayload = pure.normalizeCodexQuota(real, START)
    const clientPayload = fmt.extractCodexPayload([{ ns: 'web-enhance', value: { codexQuota: hostPayload } }])
    assert.deepEqual(clientPayload, hostPayload)
    assert.equal(fmt.formatCodexBadge(clientPayload.windows, START), 'Codex · 5h已使用— · 周已使用3% · 周窗口1%')
  })
  await test('窗口按准确时长认领、稳定排序,槽位交换或重复都不改变口径', () => {
    const raw = full()
    ;[raw.rate_limit.primary_window, raw.rate_limit.secondary_window] = [raw.rate_limit.secondary_window, raw.rate_limit.primary_window]
    assert.deepEqual(pure.normalizeCodexQuota(raw, START).windows.map((window) => window.kind), ['short', 'week'])
    raw.rate_limit.secondary_window = raw.rate_limit.primary_window
    assert.equal(pure.normalizeCodexQuota(raw, START).windows.length, 1)
    raw.rate_limit.primary_window.limit_window_seconds = 14400
    assert.equal(pure.normalizeCodexQuota(raw, START), null)
  })
  await test('坏百分比/未知窗口/伪造code-review额度拒绝,0%/100%正常', () => {
    for (const used of [NaN, Infinity, -1, 101, '3', undefined]) {
      const raw = full()
      raw.rate_limit.primary_window.used_percent = used
      raw.rate_limit.secondary_window = null
      assert.equal(pure.normalizeCodexQuota(raw, START), null)
    }
    for (const value of [null, [], {}, { code_review_rate_limit: full().rate_limit }, { rate_limit: 'bad' }]) assert.equal(pure.normalizeCodexQuota(value, START), null)
    for (const value of [0, 100]) assert.equal(pure.normalizeCodexQuota(full(value), START).windows[0].usedPercent, value)
    for (const time of [NaN, Infinity, 0, -1, 1e30]) assert.equal(pure.normalizeCodexQuota(real, time), null)
  })
  await test('重置时间优先绝对值,缺失才用明确相对值,不猜窗口起点', () => {
    const raw = full()
    const short = raw.rate_limit.primary_window
    short.reset_after_seconds = 300
    assert.equal(pure.normalizeCodexQuota(raw, START).windows[0].resetMs, START + 7200000)
    delete short.reset_at
    assert.equal(pure.normalizeCodexQuota(raw, START).windows[0].resetMs, START + 300000)
    delete short.reset_after_seconds
    assert.equal(pure.normalizeCodexQuota(raw, START).windows[0].resetMs, null)
  })
  await test('只读有效OAuth grant,不接受API-key/过期/缺accountId', () => {
    assert.deepEqual(pure.codexQuotaAuth(grant(), START), { access: SECRET, accountId: ACCOUNT })
    for (const value of [null, { kind: 'api-key', key: SECRET }, { kind: 'grant', payload: { ...grant().payload, expires: START } }, { kind: 'grant', payload: { ...grant().payload, accountId: '' } }, { kind: 'grant', payload: { ...grant().payload, type: 'api_key' } }]) assert.equal(pure.codexQuotaAuth(value, START), null)
  })
  await test('实质签名排除采样时刻,额度/套餐/重置/清空变化都不漏', () => {
    const payload = pure.normalizeCodexQuota(full(), START)
    const sig = pure.codexQuotaSignature(payload)
    assert.equal(sig, pure.codexQuotaSignature({ ...payload, fetchedAt: START + 1000 }))
    assert.notEqual(sig, pure.codexQuotaSignature({ ...payload, planType: 'plus' }))
    assert.notEqual(sig, pure.codexQuotaSignature(pure.normalizeCodexQuota(full(19), START)))
    assert.notEqual(sig, pure.codexQuotaSignature(null))
  })

  resetClock()
  await test('非Codex零外呼原样直通,未消费的Codex迭代器不启动定时器', async () => {
    const h = harness(clock)
    const originalStream = (async function* () { yield { type: 'finish' } })()
    assert.equal(h.start('openai', () => originalStream), originalStream)
    for await (const chunk of h.start('deepseek-official')) void chunk
    h.start()
    await settle()
    assert.equal(h.fetches.length, 0)
    assert.equal(clock.tasks.size, 0)
    h.dispose()
  })

  resetClock()
  await test('首采请求路径/认证头正确,原样透传且公开数据无凭据', async () => {
    const h = harness(clock, { response: real })
    const stream = h.start()
    assert.equal((await stream.next()).value.text, 'same reference')
    await settle()
    assert.equal(h.fetches.length, 1)
    const { url, init } = h.fetches[0]
    assert.equal(url, 'https://chatgpt.com/backend-api/wham/usage')
    assert.equal(init.headers.authorization, `Bearer ${SECRET}`)
    assert.equal(init.headers['chatgpt-account-id'], ACCOUNT)
    assert.equal(init.redirect, 'error')
    assert.equal(h.latest().windows[0].kind, 'week')
    h.noSecrets()
    await stream.return()
    h.dispose()
    assert.equal(clock.tasks.size, 0)
  })

  resetClock()
  await test('并发流共用一个采集器,不变额度不反复写profile;最后流结束才停表', async () => {
    const h = harness(clock)
    const first = h.start(), second = h.start()
    await first.next(); await second.next(); await settle()
    assert.equal(h.fetches.length, 1)
    assert.equal(h.updates.length, 1)
    await first.return()
    await clock.advance(20000)
    assert.equal(h.fetches.length, 2)
    assert.equal(h.updates.length, 1, '单纯采样时间变化不写profile')
    h.response = full(19)
    await clock.advance(20000)
    assert.equal(h.latest().windows[0].usedPercent, 19)
    await second.return()
    assert.equal(clock.tasks.size, 0)
    await clock.advance(60000)
    assert.equal(h.fetches.length, 3)
    h.dispose()
  })

  resetClock()
  await test('settings写失败不吞重试,下一次相同额度仍能成功发布', async () => {
    const h = harness(clock)
    h.writesFail = 1
    const stream = h.start(); await stream.next(); await settle()
    assert.equal(h.updates.length, 0)
    await clock.advance(20000)
    assert.equal(h.latest().windows[0].usedPercent, 18)
    h.noSecrets()
    await stream.return(); h.dispose()
  })

  resetClock()
  await test('缺凭据/过期与凭据读取异常都不影响模型,日志不泄露秘密', async () => {
    for (const record of [undefined, { kind: 'grant', payload: { ...grant().payload, expires: START - 1 } }]) {
      const h = harness(clock)
      h.record = record
      for await (const chunk of h.start()) void chunk
      await settle()
      assert.equal(h.fetches.length, 0)
      assert.equal(h.latest(), null)
      h.noSecrets(); h.dispose()
    }
    const h = harness(clock)
    h.readsFail = true
    for await (const chunk of h.start()) void chunk
    await settle()
    assert.ok(h.warnings.some((warning) => warning.includes('采集失败')))
    h.noSecrets(); h.dispose()
    assert.equal(clock.tasks.size, 0)
  })

  resetClock()
  await test('HTTP失败/坏JSON保留上次采样,不读取或记录错误body', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle()
    const cached = h.latest()
    h.fetcher = async () => ({ ok: false, status: 401, json() { throw new Error(SECRET) } })
    await clock.advance(20000)
    assert.equal(h.latest(), cached)
    assert.ok(h.warnings.some((warning) => warning.includes('HTTP 401')))
    h.fetcher = async () => ({ ok: true, status: 200, async json() { throw new Error(SECRET) } })
    await clock.advance(20000)
    assert.equal(h.latest(), cached)
    h.noSecrets(); await stream.return(); h.dispose()
  })

  resetClock()
  await test('10s超时覆盖响应body读取,不会把超时应答当成功发布', async () => {
    const h = harness(clock)
    let timedOut = false
    h.fetcher = async (_url, init) => ({ ok: true, status: 200, json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => { timedOut = true; reject(new Error(SECRET)) }, { once: true })
    }) })
    const stream = h.start(); await stream.next(); await settle()
    await clock.advance(10000)
    assert.equal(timedOut, true)
    assert.equal(h.updates.length, 0)
    h.noSecrets(); await stream.return(); h.dispose()
    assert.equal(clock.tasks.size, 0)
  })

  resetClock()
  await test('慢请求single-flight,即使到达下一轮tick也不会堆积外呼', async () => {
    const h = harness(clock)
    const pending = deferred()
    h.fetcher = async () => pending.promise
    const stream = h.start(); await stream.next(); await settle()
    await clock.advance(20000)
    assert.equal(h.fetches.length, 1)
    pending.resolve({ ok: true, status: 200, async json() { return full() } })
    await settle()
    assert.equal(h.updates.length, 0, '已超时的慢应答不得发布')
    await stream.return(); await settle(); h.dispose()
  })

  resetClock()
  await test('凭据删除立即清缓存/中止请求,迟到旧应答不可覆盖null', async () => {
    const h = harness(clock)
    const pending = deferred()
    h.fetcher = async () => pending.promise
    const stream = h.start(); await stream.next(); await settle()
    const signal = h.fetches[0].init.signal
    h.record = undefined; h.emit(); await settle()
    assert.equal(signal.aborted, true)
    assert.equal(h.latest(), null)
    pending.resolve({ ok: true, status: 200, async json() { return full() } })
    await settle()
    assert.equal(h.latest(), null)
    assert.ok(h.updates.every((update) => update.patch.codexQuota === null))
    h.noSecrets(); await stream.return(); h.dispose()
  })

  resetClock()
  await test('旧settings写入失败也必须排空随后到来的凭据清空,空闲时不遗留旧账号数据', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle()
    assert.equal(h.latest().windows[0].usedPercent, 18)
    const slowWrite = deferred()
    h.beforeWrite = async (patch) => {
      if (patch.codexQuota?.windows[0].usedPercent === 19) await slowWrite.promise
    }
    h.response = full(19)
    await clock.advance(20000)
    await stream.return()
    h.record = undefined; h.emit(); await settle()
    slowWrite.reject(new Error(SECRET)); await settle()
    assert.equal(h.latest(), null, '旧写失败后,新的null必须立即继续写,不能等下一次Codex流')
    assert.equal(clock.tasks.size, 0)
    h.noSecrets(); h.dispose()
  })

  resetClock()
  await test('空闲时null清空自身瞬时失败会有限本地重试,不发外部请求', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle(); await stream.return()
    h.writesFail = 1
    h.record = undefined; h.emit(); await settle()
    assert.notEqual(h.latest(), null, '第一次写失败暂保留旧采样')
    const calls = h.fetches.length
    await clock.advance(999)
    assert.notEqual(h.latest(), null)
    await clock.advance(1)
    assert.equal(h.latest(), null, '1秒本地重试应清掉旧账号')
    assert.equal(h.fetches.length, calls, '清空修复不得调用外部接口')
    assert.equal(clock.tasks.size, 0)
    h.noSecrets(); h.dispose()
  })

  resetClock()
  await test('清空持续失败只重试3次并告警,不会无界轮询或自旋', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle(); await stream.return()
    h.writesFail = 100
    h.record = undefined; h.emit(); await settle()
    const calls = h.fetches.length
    await clock.advance(21000)
    assert.equal(h.writesFail, 96, '首写+1s/5s/15s三次重试')
    assert.equal(clock.tasks.size, 0)
    assert.equal(h.fetches.length, calls)
    assert.ok(h.warnings.some((warning) => warning.includes('清空多次失败')))
    h.noSecrets(); h.dispose()
  })

  resetClock()
  await test('新账号载荷会取消旧null重试,不被迟到清空覆盖', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle()
    h.writesFail = 1
    h.record = grant('synthetic-second-account'); h.response = full(42)
    h.emit(); await settle()
    assert.equal(h.latest().windows[0].usedPercent, 42)
    await clock.advance(1000)
    assert.equal(h.latest().windows[0].usedPercent, 42)
    await stream.return(); h.dispose()
    assert.equal(clock.tasks.size, 0)
  })

  resetClock()
  await test('启动旧缓存清空重试随卸载释放,不留下空闲修复定时器', async () => {
    const h = harness(clock, { late: ['settings'], config: { codexQuota: pure.normalizeCodexQuota(real, START) } })
    h.writesFail = 1
    h.ready('settings'); await settle()
    assert.equal(clock.tasks.size, 1)
    h.dispose()
    assert.equal(clock.tasks.size, 0)
    await clock.advance(30000)
    assert.equal(h.updates.length, 0)
    assert.equal(h.fetches.length, 0)
  })

  resetClock()
  await test('换号只发布新账号数据,公开载荷无账号标识', async () => {
    const h = harness(clock)
    const stream = h.start(); await stream.next(); await settle()
    h.record = grant('synthetic-second-account')
    h.response = full(42)
    h.emit(); await settle()
    assert.equal(h.latest().windows[0].usedPercent, 42)
    assert.equal(h.fetches.at(-1).init.headers['chatgpt-account-id'], 'synthetic-second-account')
    assert.ok(h.updates.some((update) => update.patch.codexQuota === null))
    assert.ok(!JSON.stringify(h.updates).includes('synthetic-second-account'))
    h.noSecrets(); await stream.return(); h.dispose()
  })

  resetClock()
  await test('服务迟到会补采/补写,仍只在流进行时发起外部请求', async () => {
    const h = harness(clock, { late: ['credentials', 'settings'] })
    const stream = h.start(); await stream.next(); await settle()
    assert.equal(h.fetches.length, 0)
    h.ready('credentials'); await settle()
    assert.equal(h.fetches.length, 1)
    assert.equal(h.updates.length, 0)
    h.ready('settings'); await settle()
    assert.equal(h.latest().windows[0].usedPercent, 18)
    await stream.return(); h.dispose()
  })

  resetClock()
  await test('下游抛错/用户取消均释放定时器,非Codex凭据更新无影响', async () => {
    const h = harness(clock)
    const error = new Error('downstream')
    const stream = h.start('openai-codex', () => (async function* () { yield 1; throw error })())
    await stream.next(); await settle()
    const updates = h.updates.length
    h.emit('llm-pi-ai/other-provider'); await settle()
    assert.equal(h.updates.length, updates)
    await assert.rejects(stream.next(), (actual) => actual === error)
    assert.equal(clock.tasks.size, 0)
    h.dispose()
  })

  resetClock()
  await test('卸载abort在途请求,不再写settings或为迟到服务启动任务', async () => {
    const h = harness(clock)
    const pending = deferred()
    h.fetcher = async () => pending.promise
    const stream = h.start(); await stream.next(); await settle()
    h.dispose()
    assert.equal(h.fetches[0].init.signal.aborted, true)
    pending.resolve({ ok: true, status: 200, async json() { return full() } })
    h.ready('credentials'); h.ready('settings'); await settle()
    assert.equal(h.updates.length, 0)
    await stream.return()
    assert.equal(clock.tasks.size, 0)
  })

  resetClock()
  await test('入口加法装配回归:GLM原数据/预算不变,Codex写独立字段', async () => {
    // schema mock 只为执行 Config 导出;不假称验证了真实宿主表单/构建装配。
    const schema = { object: (fields) => fields, number: () => ({}), any: () => ({ volatile: () => ({ volatile: true }) }) }
    const { apply, Config } = loadSourceModule(new URL('../src/index.ts', import.meta.url), { '@deepseek-ai/schemastery': schema })
    assert.ok(Config.glmQuota && Config.codexQuota)
    const h = harness(clock, { apply, config: { fixedDaily: 14000 } })
    h.fetcher = async (url) => ({ ok: true, status: 200, async json() { return url.includes('bigmodel') ? glmReal : real } })
    for await (const chunk of h.start('zai-coding-cn')) void chunk
    await settle()
    const glm = h.updates.find((update) => update.patch.glmQuota)?.patch.glmQuota
    assert.equal(glm.fixedDaily, 14000)
    assert.equal(glm.version, 2)
    assert.equal(glm.windows[0].percentage, 17)
    assert.equal(h.updates.some((update) => Object.hasOwn(update.patch, 'codexQuota')), false)
    for await (const chunk of h.start('openai-codex')) void chunk
    await settle()
    assert.equal(h.latest().windows[0].kind, 'week')
    assert.equal(h.updates.filter((update) => update.patch.glmQuota).length, 1)
    h.noSecrets(); h.dispose()
    assert.equal(clock.tasks.size, 0)
  })

  console.log(`\n[probe] Codex 宿主源码探针:${passed} 项全部通过`)
} finally {
  Date.now = original.now
  globalThis.fetch = original.fetch
  globalThis.setTimeout = original.setTimeout
  globalThis.clearTimeout = original.clearTimeout
  globalThis.setInterval = original.setInterval
  globalThis.clearInterval = original.clearInterval
}
