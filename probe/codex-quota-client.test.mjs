/**
 * Codex 浏览器半源代码探针：只用 esbuild.transform 在内存中转译，不读写 lib。
 * vm.SourceTextModule 递归装配真实 TS/TSX；React 最小替身保留 hook 顺序、
 * effect 清理、异步更新语义，假时钟覆盖慢 RPC、门控切换与卸载。
 *
 * 运行：node --experimental-vm-modules --test probe/codex-quota-client.test.mjs
 * 本插件依赖暂缺时，可用 NODE_PATH 指向工作区已有 node_modules，无需安装。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import test from 'node:test'

const { transform } = createRequire(import.meta.url)('esbuild')
const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NOW = 1_796_468_515_000
const SHORT = { kind: 'short', windowMs: 18_000_000, resetMs: NOW + 3_600_000, usedPercent: 18 }
const WEEK = { kind: 'week', windowMs: 604_800_000, resetMs: NOW + 6 * 86_400_000, usedPercent: 35 }
const PAYLOAD = { version: 1, fetchedAt: NOW - 1_000, planType: 'pro', windows: [SHORT, WEEK] }
// 2026-12-05 实际账号只提供 primary=604800 秒、used_percent=3，secondary=null。
// 此处是宿主按真实时长归一化后的公开载荷；没有 5h 窗口，不能自行补一个。
const WEEK_ONLY = { version: 1, fetchedAt: NOW, planType: 'prolite', windows: [{ ...WEEK, resetMs: 1_797_068_863_000, usedPercent: 3 }] }
const describeValue = (payload) => ({ writable: true, hasDocument: true, namespaces: [{ ns: 'web-enhance', value: { codexQuota: payload } }] })
const outcome = (payload) => ({ ok: true, value: describeValue(payload) })

/** 假时钟只推进测试时间，绝不启动服务器或真实后台定时器。 */
function createClock() {
  let now = NOW
  let nextId = 0
  const timers = new Map()
  const add = (fn, delay, interval) => {
    const id = ++nextId
    timers.set(id, { fn, at: now + delay, interval })
    return id
  }
  return {
    now: () => now,
    setInterval: (fn, delay) => add(fn, delay, delay),
    clearInterval: (id) => timers.delete(id),
    setTimeout: (fn, delay) => add(fn, delay, null),
    clearTimeout: (id) => timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      const end = now + ms
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (next === undefined) break
        const [id, timer] = next
        now = timer.at
        if (timer.interval === null) timers.delete(id)
        else timer.at += timer.interval
        timer.fn()
      }
      now = end
    },
  }
}

/** 手动完成/拒绝 RPC，验证请求迟到时不会回写已卸载组件。 */
function deferred() {
  let resolvePromise
  let rejectPromise
  const promise = new Promise((resolve, reject) => { resolvePromise = resolve; rejectPromise = reject })
  return { promise, resolve: resolvePromise, reject: rejectPromise }
}

/**
 * 最小 hook 执行器：不替代生产函数，只控制订阅组件的渲染/提交/清理边界。
 * 每次渲染强制核对 hook 数量，能发现把路由早退放在 hook 之前的回归。
 */
function createHooks() {
  let current
  const depsEqual = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, index) => Object.is(value, b[index]))
  const take = (kind, init) => {
    assert.ok(current, `${kind} 必须在组件渲染中调用`)
    const index = current.cursor++
    if (current.slots[index] === undefined) current.slots[index] = { kind, ...init() }
    const slot = current.slots[index]
    assert.equal(slot.kind, kind, 'hook 顺序必须保持稳定')
    return slot
  }
  const react = {
    useState(initial) {
      const owner = current
      const slot = take('state', () => ({ value: typeof initial === 'function' ? initial() : initial }))
      return [slot.value, (value) => {
        owner.updates += 1
        if (!owner.mounted) { owner.afterUnmount += 1; return }
        const next = typeof value === 'function' ? value(slot.value) : value
        if (!Object.is(next, slot.value)) { slot.value = next; owner.dirty = true }
      }]
    },
    useRef(value) { return take('ref', () => ({ value: { current: value } })).value },
    useMemo(factory, deps) {
      const slot = take('memo', () => ({ deps: undefined }))
      if (!depsEqual(slot.deps, deps)) { slot.value = factory(); slot.deps = deps }
      return slot.value
    },
    useEffect(setup, deps) {
      const slot = take('effect', () => ({ deps: undefined, cleanup: undefined }))
      if (!depsEqual(slot.deps, deps)) {
        current.effects.push(() => { slot.cleanup?.(); slot.deps = deps; slot.cleanup = setup() })
      }
    },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const mount = (component, initialProps) => {
    const runner = {
      component, props: initialProps, slots: [], effects: [], cursor: 0,
      mounted: true, dirty: false, updates: 0, afterUnmount: 0, output: undefined, hookCount: undefined,
      render(props = this.props) {
        this.props = props
        this.cursor = 0
        this.effects = []
        this.dirty = false
        current = this
        try { this.output = this.component(this.props) } finally { current = undefined }
        if (this.hookCount !== undefined) assert.equal(this.cursor, this.hookCount, '路由切换不能改变 hook 数量')
        this.hookCount = this.cursor
        for (const effect of this.effects) effect()
        return this.output
      },
      flush() {
        let renders = 0
        while (this.dirty && this.mounted) {
          assert.ok(++renders < 30, '组件不能陷入无限更新')
          this.render()
        }
        return this.output
      },
      async settle() {
        // 排空原生/VM 两个 realm 的 Promise 微任务，再提交由它们触发的渲染。
        await new Promise((done) => setImmediate(done))
        return this.flush()
      },
      unmount() {
        this.mounted = false
        for (const slot of this.slots) if (slot.kind === 'effect') slot.cleanup?.()
      },
    }
    runner.render()
    runner.flush()
    return runner
  }
  return { react, mount }
}

/** 源码模块加载器：只缓存内存模块，类型导入会由 transform 擦除。 */
async function runtime(entry = 'src/client/codex-quota.tsx') {
  const clock = createClock()
  const hooks = createHooks()
  const document = {
    documentElement: { dataset: {} }, head: { appendChild() {} }, body: {},
    title: 'DSH', hidden: false, querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ dataset: {}, appendChild() {} }), addEventListener() {}, removeEventListener() {},
  }
  const storage = new Map()
  class ClockDate extends Date { static now() { return clock.now() } }
  const context = vm.createContext({
    Date: ClockDate, document, AbortController,
    setInterval: clock.setInterval, clearInterval: clock.clearInterval,
    setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    window: { addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)) },
    console: { info() {}, warn() {}, debug() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  })
  const jsx = (type, props) => ({ type, props })
  const externals = new Map(Object.entries({
    react: hooks.react,
    'react/jsx-runtime': { jsx, jsxs: jsx, Fragment: Symbol('Fragment') },
    'react-dom': { createPortal: (node) => node },
    '@deepseek-ai/dsh-client-ui-primitives': { Tooltip: ({ children }) => children, Switch: () => null, IconThinkOutlineMedium: () => null },
  }))
  const modules = new Map()
  const synthetic = new Map()
  async function compile(path) {
    if (!modules.has(path)) modules.set(path, (async () => {
      const source = readFileSync(path, 'utf8')
      const { code } = await transform(source, { loader: extname(path) === '.tsx' ? 'tsx' : 'ts', format: 'esm', jsx: 'automatic', target: 'es2022', sourcefile: path })
      return new vm.SourceTextModule(code, { context, identifier: path })
    })())
    return modules.get(path)
  }
  async function linker(specifier, parent) {
    if (externals.has(specifier)) {
      if (!synthetic.has(specifier)) {
        const values = externals.get(specifier)
        synthetic.set(specifier, new vm.SyntheticModule(Object.keys(values), function () {
          for (const [name, value] of Object.entries(values)) this.setExport(name, value)
        }, { context, identifier: specifier }))
      }
      return synthetic.get(specifier)
    }
    assert.ok(specifier.startsWith('.'), `未预期的浏览器运行时依赖：${specifier}`)
    const base = resolve(dirname(parent.identifier), specifier)
    const path = [base, `${base}.ts`, `${base}.tsx`].find((candidate) => existsSync(candidate))
    assert.ok(path, `源码依赖必须存在：${base}`)
    return compile(path)
  }
  async function load(path) {
    const module = await compile(resolve(ROOT, path))
    if (module.status === 'unlinked') await module.link(linker)
    if (module.status !== 'evaluated') await module.evaluate()
    return module.namespace
  }
  return { clock, document, context, mount: hooks.mount, load, exports: await load(entry) }
}

function text(node) {
  if (node === null || node === undefined) return ''
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node !== 'object') return String(node)
  return text(node.props?.children)
}

const diagnostic = (env) => JSON.parse(env.document.documentElement.dataset.dshWebeCodexQuota)
const descriptors = (payload) => describeValue(payload).namespaces

function mockContext(remote) {
  const registrations = []
  const cleanups = []
  return {
    remote, registrations,
    slots: {
      inject(_name, setup) { return setup() },
      register(definition, component) { registrations.push({ ...definition, component }); return () => {} },
    },
    // 未提供的服务保持静默等待，与真实 cordis 的缺服务行为一致。
    inject() {}, on: () => () => {},
    effect(setup) { const cleanup = setup(); if (typeof cleanup === 'function') cleanups.push(cleanup); return () => cleanup?.() },
    dispose() { for (const cleanup of cleanups) cleanup() },
  }
}

test('实测只有周窗口：5h为—、周已使用3%，不按 primary 槽位推断', async () => {
  const env = await runtime('src/client/codex-quota-format.ts')
  const fmt = env.exports
  const payload = fmt.extractCodexPayload(descriptors(WEEK_ONLY))
  assert.equal(payload.windows.length, 1)
  assert.equal(payload.windows[0].kind, 'week')
  assert.equal(fmt.formatCodexBadge(payload.windows, NOW), 'Codex · 5h已使用— · 周已使用3% · 周窗口1%')
  assert.match(fmt.formatCodexTooltip(payload, NOW), /5h额度距重置：接口未提供，已使用—/)
})

test('两窗口直接显示服务端已使用百分比，0/100边界与缺窗口都明确显示', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  assert.equal(fmt.formatCodexBadge(PAYLOAD.windows, NOW), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14%')
  assert.equal(fmt.formatCodexBadge([{ ...SHORT, usedPercent: 0 }, { ...WEEK, usedPercent: 100 }], NOW), 'Codex · 5h已使用0% · 周已使用100% · 周窗口14%')
  assert.equal(fmt.formatCodexBadge([], NOW), 'Codex · 5h已使用— · 周已使用—')
  assert.equal(fmt.formatCodexBadge([SHORT], NOW), 'Codex · 5h已使用18% · 周已使用—')
  assert.equal(fmt.formatCodexBadge([WEEK, SHORT], NOW), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14%', '服务端窗口顺序不能改变标签')
})

test('重置点到达即待更新，缺reset保留实测用量，绝不推测已使用额度清零', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  const expired = { ...SHORT, resetMs: NOW }
  assert.equal(fmt.formatCodexBadge([expired, WEEK], NOW), 'Codex · 5h待更新 · 周已使用35% · 周窗口14%')
  assert.equal(fmt.formatCodexBadge([{ ...WEEK, resetMs: NOW - 1 }], NOW), 'Codex · 5h已使用— · 周待更新 · 周窗口100%')
  const missingReset = { ...SHORT, resetMs: null }
  assert.equal(fmt.formatCodexBadge([missingReset], NOW + 86_400_000), 'Codex · 5h已使用18% · 周已使用—')
  assert.match(fmt.formatCodexTooltip({ ...PAYLOAD, windows: [missingReset] }, NOW), /5h额度距重置：重置时间未提供，已使用18%/)
  assert.match(fmt.formatCodexTooltip({ ...PAYLOAD, windows: [expired] }, NOW), /重置时间已到，待更新（缓存已使用18%）/)
})

test('tooltip展示两个本地重置日期、倒计时、采样时刻与缓存说明', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  const label = fmt.formatCodexTooltip(PAYLOAD, NOW)
  const date = new Date(SHORT.resetMs)
  const pad = (value) => String(value).padStart(2, '0')
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  assert.ok(label.includes(`5h额度距重置：1小时；重置于 ${local}；已使用18%`))
  assert.match(label, /周额度距重置：6天.*已使用35%/)
  assert.ok(label.indexOf('周额度距重置：') < label.indexOf('5h额度距重置：'), '悬浮提示优先给周重置倒计时')
  assert.doesNotMatch(label, /剩余\d+%/, '弹框也不混入剩余额度百分比')
  assert.match(label, /周窗口已过 14%（时间进度，非额度使用比例）/)
  assert.ok(label.includes(`数据更新时间：${fmt.formatCodexDateTime(PAYLOAD.fetchedAt)}`))
  assert.match(label, /缓存数据.*每5秒仅读取宿主缓存，并非实时用量/)
  assert.match(fmt.formatCodexTooltip({ ...PAYLOAD, windows: [{ ...SHORT, resetMs: NOW + 1 }] }, NOW), /不足1分/)
})

test('已使用直接按服务端数值取整，不再做100减法或混用剩余口径', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  assert.equal(fmt.formatCodexBadge([{ ...WEEK, usedPercent: 8.4 }], NOW), 'Codex · 5h已使用— · 周已使用8% · 周窗口14%')
})

test('悬浮重置倒计时随时间缩短，到点保留缓存用量并明确等待更新', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  const payload = { ...PAYLOAD, windows: [{ ...SHORT, resetMs: NOW + 90_000 }] }
  assert.match(fmt.formatCodexTooltip(payload, NOW), /5h额度距重置：1分；/)
  assert.match(fmt.formatCodexTooltip(payload, NOW + 60_000), /5h额度距重置：不足1分；/)
  assert.match(fmt.formatCodexTooltip(payload, NOW + 90_000), /5h额度距重置：重置时间已到，待更新（缓存已使用18%）/)
})

test('周窗口进度复用GLM口径，直接与额度已使用百分比对照', async () => {
  const env = await runtime('src/client/codex-quota-format.ts')
  const glm = await env.load('src/client/quota-format.ts')
  const week = { ...WEEK, resetMs: NOW + WEEK.windowMs / 2, usedPercent: 7 }
  const progress = glm.windowElapsedPercent({ startMs: week.resetMs - week.windowMs, windowMs: week.windowMs }, NOW)
  assert.equal(progress, 50)
  assert.equal(env.exports.formatCodexBadge([week], NOW), 'Codex · 5h已使用— · 周已使用7% · 周窗口50%')
  assert.match(env.exports.formatCodexTooltip({ ...PAYLOAD, windows: [week] }, NOW), /周窗口已过 50%（时间进度，非额度使用比例）/)
  assert.equal(env.exports.formatCodexBadge([{ ...week, usedPercent: 99 }], NOW), 'Codex · 5h已使用— · 周已使用99% · 周窗口50%')
})

test('周窗口时间进度在起点/未来起点/重置后分别钳到0/0/100，不虚构下一周', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  for (const delta of [0, 1_000]) {
    assert.equal(fmt.formatCodexBadge([{ ...WEEK, resetMs: NOW + WEEK.windowMs + delta }], NOW), 'Codex · 5h已使用— · 周已使用35% · 周窗口0%')
  }
  for (const resetMs of [NOW, NOW - WEEK.windowMs]) {
    assert.equal(fmt.formatCodexBadge([{ ...WEEK, resetMs }], NOW), 'Codex · 5h已使用— · 周待更新 · 周窗口100%')
  }
})

test('缺周窗口或周重置时间时不猜时间进度，不影响已知已使用百分比', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  assert.equal(fmt.formatCodexBadge([{ ...WEEK, resetMs: null }], NOW), 'Codex · 5h已使用— · 周已使用35%')
  assert.equal(fmt.formatCodexBadge([SHORT], NOW), 'Codex · 5h已使用18% · 周已使用—')
  assert.doesNotMatch(fmt.formatCodexTooltip({ ...PAYLOAD, windows: [{ ...WEEK, resetMs: null }] }, NOW), /周窗口已过/)
})

test('周窗口时间进度沿现有5秒时钟推进，不等待新额度或新增查询', async () => {
  const env = await runtime()
  const pending = deferred()
  let calls = 0
  // 起始时刚好低于14.5%,五秒后越过舍入点,额度采样本身始终不变。
  const payload = { ...PAYLOAD, windows: [{ ...WEEK, resetMs: NOW + WEEK.windowMs * 0.855 + 1_000 }] }
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { return ++calls === 1 ? Promise.resolve(outcome(payload)) : pending.promise } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用— · 周已使用35% · 周窗口14%')
  env.clock.advance(5_000); await badge.settle()
  assert.equal(calls, 2, '仍只走已有的5秒本地describe节奏')
  assert.equal(text(badge.output), 'Codex · 5h已使用— · 周已使用35% · 周窗口15%')
  badge.unmount()
  assert.equal(env.clock.pending(), 0)
})

test('版本、有限数、百分比、时长、重复窗口及嵌套坏形状严格拒绝', async () => {
  const fmt = (await runtime('src/client/codex-quota-format.ts')).exports
  const badPayloads = [
    null, [], {}, { ...PAYLOAD, version: 2 }, { ...PAYLOAD, version: '1' },
    ...[NaN, Infinity, -1, '123', 8_640_000_000_000_001].map((fetchedAt) => ({ ...PAYLOAD, fetchedAt })),
    { ...PAYLOAD, planType: 123 }, { ...PAYLOAD, planType: undefined }, { ...PAYLOAD, windows: null }, { ...PAYLOAD, windows: [] },
    ...[NaN, Infinity, -1, 100.001, '18', undefined].map((usedPercent) => ({ ...PAYLOAD, windows: [{ ...SHORT, usedPercent }] })),
    ...[NaN, Infinity, -1, undefined, '123', 8_640_000_000_000_001].map((resetMs) => ({ ...PAYLOAD, windows: [{ ...SHORT, resetMs }] })),
    ...[0, Infinity, NaN, 3_600_000, '18000000'].map((windowMs) => ({ ...PAYLOAD, windows: [{ ...SHORT, windowMs }] })),
    { ...PAYLOAD, windows: [{ ...SHORT, kind: 'week' }] }, { ...PAYLOAD, windows: [{ ...SHORT, kind: 'other' }] },
    { ...PAYLOAD, windows: [SHORT, SHORT] }, { ...PAYLOAD, windows: [null] },
  ]
  for (const payload of badPayloads) assert.equal(fmt.extractCodexPayload(descriptors(payload)), null)
  for (const rows of [undefined, [null, 1, 'bad'], [{ ns: 'web-enhance', value: null }], [{ ns: 'wrong', value: { codexQuota: PAYLOAD } }]]) {
    assert.equal(fmt.extractCodexPayload(rows), null)
  }
  assert.equal(fmt.extractCodexPayload(descriptors({ ...PAYLOAD, windows: [{ ...SHORT, resetMs: null }], planType: null })).windows[0].resetMs, null)
  assert.equal(fmt.extractCodexPayload(descriptors({ ...PAYLOAD, windows: [] })), null, '宿主不发送空窗口载荷，损坏数据不能显示ready')
})

test('provider严格相等，不能按gpt模型名或相似路由名推断', async () => {
  const env = await runtime('src/client/codex-quota-format.ts')
  const cost = await env.load('src/client/cost.ts')
  const fmt = env.exports
  assert.equal(fmt.isCodexRoute('openai-codex'), true)
  for (const provider of [undefined, 'openai', 'my-gateway', 'OpenAI-Codex', 'openai-codex-pro']) assert.equal(fmt.isCodexRoute(provider), false)
  const route = cost.latestRouteInfo({ requests: [
    { startSeq: 1, startedAt: 1, requestConfig: { provider: 'openai-codex', model: 'gpt-6.1' } },
    { startSeq: 2, startedAt: 2, requestConfig: { provider: 'openai', model: 'gpt-6.1' } },
  ] })
  assert.equal(fmt.isCodexRoute(route.provider), false, '最新路由离开Codex后必须隐藏')
  const actual = cost.latestRouteInfo({ requests: [{ startSeq: 1, startedAt: 1, requestConfig: { provider: 'openai' }, providerMetadata: { provider: 'openai-codex' } }] })
  assert.equal(fmt.isCodexRoute(actual.provider), true, '沿用既有真实providerMetadata优先级')
})

test('inactive不发RPC/不设轮询，服务缺失不崩溃，迟到服务下个5秒可恢复', async () => {
  const env = await runtime()
  let calls = 0
  const ctx = {}
  env.exports.setCodexQuotaClientCtx(ctx)
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: false })
  assert.equal(badge.output, null)
  assert.equal(env.clock.pending(), 0)
  assert.equal(diagnostic(env).active, false)
  badge.render({ active: true }); badge.flush()
  assert.equal(diagnostic(env).remoteReady, false)
  assert.match(text(badge.output), /Codex · 5h已使用— · 周已使用— · 服务未就绪/)
  ctx.remote = { settings: { async describe() { calls += 1; return outcome(WEEK_ONLY) } } }
  env.clock.advance(4_999); await badge.settle()
  assert.equal(calls, 0)
  env.clock.advance(1); await badge.settle()
  assert.equal(calls, 1)
  assert.equal(text(badge.output), 'Codex · 5h已使用— · 周已使用3% · 周窗口1%')
  assert.equal(diagnostic(env).status, 'ready')
  badge.unmount()
  assert.equal(env.clock.pending(), 0)
})

test('remote存在但settings缺失或服务getter抛错均只降级', async () => {
  for (const ctx of [{ remote: {} }, { get remote() { throw new Error('服务读取失败') } }]) {
    const env = await runtime()
    env.exports.setCodexQuotaClientCtx(ctx)
    const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
    await badge.settle()
    assert.match(text(badge.output), /服务未就绪|更新失败/)
    assert.equal(diagnostic(env).hasPayload, false)
    badge.unmount()
  }
})

test('挂载立刻读取且只每5秒轮询，复用Tooltip与dsh-webe-cost样式', async () => {
  const env = await runtime()
  let calls = 0
  const settings = { async describe() { assert.equal(this, settings, '保留remote方法接收者'); calls += 1; return outcome(PAYLOAD) } }
  env.exports.setCodexQuotaClientCtx({ remote: { settings } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  assert.equal(calls, 1)
  assert.equal(text(badge.output), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14%')
  assert.equal(badge.output.props.side, 'top')
  assert.equal(badge.output.props.delayMs, 500)
  assert.equal(badge.output.props.portal, true, '官方composer.dock契约要求fixed弹层挂到document.body,否则受composer定位容器影响')
  assert.match(badge.output.props.label, /周额度距重置：6天/)
  assert.match(badge.output.props.label, /5h额度距重置：1小时/)
  assert.equal(badge.output.props.children.props.className, 'dsh-webe-cost')
  env.clock.advance(4_999); await badge.settle(); assert.equal(calls, 1)
  env.clock.advance(1); await badge.settle(); assert.equal(calls, 2)
  assert.equal(diagnostic(env).payloadAgeMs, 6_000)
  badge.unmount()
})

test('20秒慢RPC不堆积，等待中重置展示继续推进且15秒超时必须可见', async () => {
  const env = await runtime()
  const slow = deferred()
  let calls = 0
  const payload = { ...PAYLOAD, windows: [{ ...SHORT, resetMs: NOW + 10_000 }, WEEK] }
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { return ++calls === 1 ? Promise.resolve(outcome(payload)) : slow.promise } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  env.clock.advance(20_000); await badge.settle()
  assert.equal(calls, 2, '多个5秒tick不能为尚未完成的RPC叠发请求')
  assert.equal(text(badge.output), 'Codex · 5h待更新 · 周已使用35% · 周窗口14% · 更新失败')
  assert.equal(diagnostic(env).timedOut, true)
  assert.match(diagnostic(env).error, /timeout/)
  slow.resolve(outcome(payload)); await badge.settle()
  assert.equal(calls, 2)
  assert.equal(diagnostic(env).status, 'error', '迟到成功不能自行恢复ready')
  badge.unmount()
})

test('未超时的active切换接续同一个RPC，旧effect不得重复回写', async () => {
  const env = await runtime()
  const slow = deferred()
  let calls = 0
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { calls += 1; return slow.promise } } } })
  const view = env.mount(({ active }) => env.exports.useCodexQuotaView(active), { active: true })
  view.render({ active: false }); view.flush()
  assert.equal(env.clock.pending(), 0)
  env.clock.advance(10_000)
  view.render({ active: true }); view.flush()
  assert.equal(calls, 1, '新的active effect应await旧Promise，而非发第二个RPC')
  const updatesBefore = view.updates
  slow.resolve(outcome(PAYLOAD)); await view.settle()
  assert.equal(view.updates, updatesBefore + 1, '只有当前effect能写入结果')
  assert.equal(view.output.status, 'ready')
  view.unmount()
})

test('先成功A再永久pending超过15秒：旧值保留、失败可见且永不叠发', async () => {
  const env = await runtime()
  const pending = deferred()
  let calls = 0
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { return ++calls === 1 ? Promise.resolve(outcome(PAYLOAD)) : pending.promise } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  env.clock.advance(5_000); await badge.settle()
  assert.equal(calls, 2)
  assert.equal(diagnostic(env).pendingStartedAt, NOW + 5_000)
  env.clock.advance(14_999); await badge.settle()
  assert.equal(diagnostic(env).status, 'ready', '15秒之前不应提前失败')
  env.clock.advance(1); await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14% · 更新失败')
  assert.match(badge.output.props.label, /超过15秒（timeout），无法确认最新用量/)
  assert.match(badge.output.props.label, /上次成功读取的缓存，未能确认最新用量/)
  assert.equal(diagnostic(env).describeOk, false)
  assert.equal(diagnostic(env).pendingAgeMs, 15_000)
  assert.equal(diagnostic(env).timedOut, true)
  env.clock.advance(60_000); await badge.settle()
  assert.equal(calls, 2, '不支持abort的永久在途请求不能因超时而释放锁')
  assert.equal(diagnostic(env).hasPayload, true)
  assert.equal(diagnostic(env).status, 'error')
  badge.unmount()
  assert.equal(env.clock.pending(), 0)
})

test('已超时请求的迟到成功/拒绝都被隔离，后续fresh RPC成功才恢复', async () => {
  for (const reject of [false, true]) {
    const env = await runtime()
    const late = deferred()
    const fresh = deferred()
    const latePayload = { ...PAYLOAD, windows: [{ ...SHORT, usedPercent: 99 }, WEEK] }
    const freshPayload = { ...PAYLOAD, fetchedAt: NOW + 25_000, windows: [{ ...SHORT, usedPercent: 20 }, WEEK] }
    let calls = 0
    env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() {
      calls += 1
      if (calls === 1) return Promise.resolve(outcome(PAYLOAD))
      return calls === 2 ? late.promise : fresh.promise
    } } } })
    const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
    await badge.settle()
    env.clock.advance(20_000); await badge.settle()
    if (reject) late.reject(new Error('迟到拒绝'))
    else late.resolve(outcome(latePayload))
    await badge.settle()
    assert.equal(text(badge.output), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14% · 更新失败', '迟到载荷不得覆盖缓存A')
    assert.match(diagnostic(env).error, /timeout/, '迟到拒绝也不应替换已确认的超时原因')
    assert.equal(diagnostic(env).timedOut, true)
    assert.equal(diagnostic(env).pendingStartedAt, null, '真实结束后才释放在途锁')
    assert.equal(calls, 2, '不能在迟到响应回调里立即自行叠发请求')
    env.clock.advance(5_000); await badge.settle()
    assert.equal(calls, 3)
    assert.equal(diagnostic(env).status, 'error', 'fresh RPC尚未成功前不能恢复ready')
    fresh.resolve(outcome(freshPayload)); await badge.settle()
    assert.equal(text(badge.output), 'Codex · 5h已使用20% · 周已使用35% · 周窗口14%')
    assert.equal(diagnostic(env).status, 'ready')
    assert.equal(diagnostic(env).timedOut, false)
    assert.equal(diagnostic(env).error, null)
    badge.unmount()
  }
})

test('active切换不重置起始时刻，未到期继续等、已超时切换仍保留失败', async () => {
  for (const inactiveMs of [5_000, 15_000]) {
    const env = await runtime()
    const slow = deferred()
    let calls = 0
    env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { calls += 1; return slow.promise } } } })
    const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
    env.clock.advance(5_000); await badge.settle()
    badge.render({ active: false }); badge.flush()
    assert.equal(env.clock.pending(), 0)
    env.clock.advance(inactiveMs)
    badge.render({ active: true }); badge.flush()
    assert.equal(calls, 1)
    assert.equal(diagnostic(env).pendingStartedAt, NOW)
    if (inactiveMs === 5_000) {
      assert.equal(diagnostic(env).timedOut, false)
      env.clock.advance(5_000); await badge.settle()
    }
    assert.equal(diagnostic(env).status, 'error', '15秒预算必须从第一次请求算起')
    assert.equal(diagnostic(env).timedOut, true)
    badge.render({ active: false }); badge.flush()
    env.clock.advance(5_000)
    badge.render({ active: true }); badge.flush()
    assert.equal(diagnostic(env).status, 'error', 'timeout不能因再次active而消失')
    slow.resolve(outcome(PAYLOAD)); await badge.settle()
    assert.equal(diagnostic(env).status, 'error')
    assert.equal(diagnostic(env).hasPayload, false, '超时载荷不得首次建立缓存')
    assert.equal(calls, 1)
    badge.unmount()
  }
})

test('inactive期间迟到完成也保留超时事实，重新active不能误认ready', async () => {
  const env = await runtime()
  const late = deferred()
  const fresh = deferred()
  let calls = 0
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { return ++calls === 1 ? late.promise : fresh.promise } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  badge.render({ active: false }); badge.flush()
  env.clock.advance(20_000)
  const updatesBefore = badge.updates
  late.resolve(outcome(PAYLOAD)); await badge.settle()
  assert.equal(badge.updates, updatesBefore, 'inactive旧effect不能回写状态')
  badge.render({ active: true }); badge.flush()
  assert.equal(calls, 2, '已真实结束后允许开始fresh RPC')
  assert.equal(diagnostic(env).status, 'error')
  assert.equal(diagnostic(env).timedOut, true)
  assert.equal(diagnostic(env).hasPayload, false)
  fresh.resolve(outcome(PAYLOAD)); await badge.settle()
  assert.equal(diagnostic(env).status, 'ready')
  assert.equal(diagnostic(env).timedOut, false)
  badge.unmount()
})

test('折叠失败/异常保留旧值且默认可见，随后成功恢复状态', async () => {
  const env = await runtime()
  let mode = 'ok'
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { async describe() {
    if (mode === 'folded') return { ok: false, error: { code: 'rpc/offline', message: '本地RPC断开' } }
    if (mode === 'throw') throw new Error('网络错误')
    return outcome(PAYLOAD)
  } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  mode = 'folded'; env.clock.advance(5_000); await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14% · 更新失败')
  assert.match(badge.output.props.label, /本地RPC断开/)
  assert.match(badge.output.props.label, /上次成功读取的缓存/)
  assert.equal(diagnostic(env).describeOk, false)
  mode = 'throw'; env.clock.advance(5_000); await badge.settle()
  assert.equal(diagnostic(env).error, '网络错误')
  assert.equal(diagnostic(env).hasPayload, true)
  mode = 'ok'; env.clock.advance(5_000); await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用18% · 周已使用35% · 周窗口14%')
  assert.equal(diagnostic(env).error, null)
  badge.unmount()
})

test('成功describe的null与坏载荷必须清空旧账号数据，不能误当失败保留', async () => {
  const env = await runtime()
  let payload = PAYLOAD
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { async describe() { return outcome(payload) } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  payload = null; env.clock.advance(5_000); await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用— · 周已使用— · 暂无数据')
  assert.equal(diagnostic(env).hasPayload, false)
  assert.equal(diagnostic(env).describeOk, true)
  payload = PAYLOAD; env.clock.advance(5_000); await badge.settle()
  assert.equal(diagnostic(env).hasPayload, true)
  for (const invalid of [{ ...PAYLOAD, windows: [{ ...SHORT, usedPercent: Infinity }] }, { ...PAYLOAD, windows: [] }]) {
    payload = PAYLOAD; env.clock.advance(5_000); await badge.settle()
    assert.equal(diagnostic(env).hasPayload, true)
    payload = invalid; env.clock.advance(5_000); await badge.settle()
    assert.equal(diagnostic(env).hasPayload, false)
    assert.equal(diagnostic(env).status, 'no-payload')
    assert.match(text(badge.output), /5h已使用— · 周已使用—/)
  }
  badge.unmount()
})

test('超时前后卸载都清轮询，迟到成功/拒绝不能setState或改回active诊断', async () => {
  for (const delay of [0, 20_000]) for (const reject of [false, true]) {
    const env = await runtime()
    const slow = deferred()
    let calls = 0
    env.exports.setCodexQuotaClientCtx({ remote: { settings: { describe() { calls += 1; return slow.promise } } } })
    const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
    env.clock.advance(delay); await badge.settle()
    badge.unmount()
    const before = env.document.documentElement.dataset.dshWebeCodexQuota
    assert.equal(diagnostic(env).active, false)
    assert.equal(env.clock.pending(), 0)
    if (reject) slow.reject(new Error('迟到错误'))
    else slow.resolve(outcome(PAYLOAD))
    await badge.settle()
    env.clock.advance(30_000)
    assert.equal(calls, 1)
    assert.equal(badge.afterUnmount, 0)
    assert.equal(env.document.documentElement.dataset.dshWebeCodexQuota, before)
  }
})

test('同dock的GLM悬浮明细也必须portal到body，不改变额度或倒计时', async () => {
  const env = await runtime('src/client/glm-quota.tsx')
  const quota = { version: 2, fetchedAt: NOW, fixedDaily: 0, level: 'pro', windows: [{ kind: 'week', startMs: WEEK.resetMs - WEEK.windowMs, resetMs: WEEK.resetMs, windowMs: WEEK.windowMs, current: 35, total: 100, remaining: 65, percentage: 35 }] }
  env.exports.setQuotaClientCtx({ remote: { settings: { async describe() { return { ok: true, value: { namespaces: [{ ns: 'web-enhance', value: { glmQuota: quota } }] } } } } } })
  const badge = env.mount(env.exports.GlmQuotaBadge, { active: true })
  await badge.settle()
  assert.equal(badge.output.props.portal, true)
  assert.match(badge.output.props.label, /距离重置 6天/)
  assert.match(text(badge.output), /周额度35%.*周窗口14%/)
  badge.unmount()
  assert.equal(env.clock.pending(), 0)
})

test('源代码apply复用既有dock/inject，真实门控切换保持hook顺序与GLM/DeepSeek行为', async () => {
  const env = await runtime('src/client/index.tsx')
  const codex = await env.load('src/client/codex-quota.tsx')
  const glm = await env.load('src/client/glm-quota.tsx')
  const ctx = mockContext(undefined)
  assert.deepEqual(
    Array.from(env.exports.inject),
    ['sessions', 'slots', 'remote', 'remote.settings', 'uiSession.sessionStatus'],
  )
  assert.doesNotThrow(() => env.exports.apply(ctx), '缺remote不能使整页装配失败')
  const dock = ctx.registrations.filter((row) => row.name === 'conversation.composer.dock')
  assert.equal(dock.length, 1, '不得另造一个重复额度dock条目')
  assert.equal(dock[0].id, 'web-enhance-session-cost')
  let requests = [{ startSeq: 1, startedAt: 1, requestConfig: { provider: 'openai-codex', model: 'glm-alias' } }]
  const meter = env.mount(dock[0].component, {
    sessionId: 'probe-codex', useSession: (selector) => selector({ views: new Map() }),
    useTrajectory: (selector) => selector({ requests }), useProjection: () => undefined,
  })
  assert.equal(meter.output.type, codex.CodexQuotaBadge, 'Codex provider判断先于GLM模型名兜底')
  const badge = env.mount(meter.output.type, meter.output.props)
  await badge.settle()
  assert.match(text(badge.output), /服务未就绪/, 'apply确实把缺remote的ctx交给了Codex模块')
  badge.unmount()
  requests = [...requests, { startSeq: 2, startedAt: 2, requestConfig: { provider: 'openai', model: 'gpt-6.1' } }]
  meter.render(); meter.flush()
  assert.equal(meter.output, null, '最新provider不是openai-codex，即使gpt模型也不显示')
  assert.equal(JSON.parse(env.document.documentElement.dataset.dshWebeCost).codex, false)
  requests = [...requests, { startSeq: 3, startedAt: 3, requestConfig: { provider: 'zai', model: 'glm-5.3' } }]
  meter.render(); meter.flush()
  assert.equal(meter.output.type, glm.GlmQuotaBadge)
  requests = [...requests, { startSeq: 4, startedAt: 4, requestConfig: { provider: 'deepseek-official', model: 'deepseek-flash' }, usage: { inputTokens: 100, outputTokens: 50 } }]
  meter.render(); meter.flush()
  assert.match(text(meter.output), /¥/)
  assert.equal(meter.output.props.portal, true, '同dock的DeepSeek价格悬浮明细遵守同一portal契约')
  requests = [...requests, { startSeq: 5, startedAt: 5, providerMetadata: { provider: 'openai-codex', model: 'gpt-6.1' } }]
  meter.render(); meter.flush()
  assert.equal(meter.output.type, codex.CodexQuotaBadge)
  meter.unmount(); ctx.dispose()
})

test('无document环境诊断静默降级，不影响额度读取和渲染', async () => {
  const env = await runtime()
  env.context.document = undefined
  env.exports.setCodexQuotaClientCtx({ remote: { settings: { async describe() { return outcome(WEEK_ONLY) } } } })
  const badge = env.mount(env.exports.CodexQuotaBadge, { active: true })
  await badge.settle()
  assert.equal(text(badge.output), 'Codex · 5h已使用— · 周已使用3% · 周窗口1%')
  badge.unmount()
})
