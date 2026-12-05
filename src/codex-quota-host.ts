/**
 * Codex 额度宿主采集器:沿用 GLM 的 llm/stream → settings volatile 中继。
 *
 * 与 GLM 分开装配,不替换已验证的 GLM 触发/算账逻辑。OAuth 只读,外部
 * 请求不进入模型调用的 await 链;服务缺失、网络失败、settings 写入失败都
 * 只能让额度展示降级,不能让用户的模型请求失败。所有警告只用固定文案,
 * 不打印异常原文、响应 body 或凭据对象,防止上游错误意外带出秘密。
 */
import {
  CODEX_CREDENTIAL_KEY,
  CODEX_PROVIDER,
  CODEX_QUOTA_FIELD,
  CODEX_QUOTA_URL,
  codexQuotaAuth,
  codexQuotaSignature,
  normalizeCodexQuota,
} from './codex-quota'
import type { CodexQuotaPayload } from './codex-quota'

interface StreamCallInfo {
  provider?: string
  model?: string
}
interface HostEventOptions {
  global?: boolean
  prepend?: boolean
}
interface CodexCredentials {
  /** 老宿主可能没有结构化凭据面,此时仅此功能缺席。 */
  readRecord?(key: string): Promise<unknown>
}
interface CodexSettings {
  update(ns: string, patch: Record<string, unknown>, expectedRevision: number | undefined): Promise<unknown>
}
export interface CodexQuotaHostContext {
  on(event: 'llm/stream', listener: (options: StreamCallInfo, next: () => AsyncIterable<unknown>) => unknown, options?: HostEventOptions): void
  on(event: 'credentials/record-updated', listener: (key: string) => void, options?: HostEventOptions): void
  effect(setup: () => (() => void) | void, label?: string): void
  inject(services: string[], callback: (scope: CodexQuotaHostContext) => void): void
  logger: { warn(message: unknown): void }
}

const ENTRY_ID = 'web-enhance'
const FETCH_INTERVAL_MS = 20_000
const MIN_FETCH_GAP_MS = 15_000
const FETCH_TIMEOUT_MS = 10_000
const WARN_INTERVAL_MS = 60_000
/** 清空旧账号缓存是安全动作,即使空闲也允许有限的本地修复,绝不外呼。 */
const CLEAR_RETRY_DELAYS_MS = [1_000, 5_000, 15_000] as const

/** 不持久化认证信息,缓存只允许在当前凭据世代内发布。 */
export function installCodexQuota(ctx: CodexQuotaHostContext, config: unknown): void {
  let credentials: CodexCredentials | undefined
  let settings: CodexSettings | undefined
  let disposed = false
  let activeStreams = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let controller: AbortController | null = null
  let inFlight: Promise<void> | null = null
  let lastFetchAt = -Infinity
  let generation = 0
  let accountId: string | null = null
  let retryAfterFlight = false
  const warnings = new Map<string, number>()

  // 写入和清空共用一条串行队列。换号时即使旧写入已经进入 settings,
  // 新的 null 也必在它之后落地,不能让旧账号的慢应答覆盖新账号的缓存。
  let desired: CodexQuotaPayload | null | undefined
  let desiredRevision = 0
  let writtenSignature: string | undefined
  let publishing: Promise<void> | null = null
  let clearRetryTimer: ReturnType<typeof setTimeout> | null = null
  let clearRetryCount = 0

  const warn = (message: string): void => {
    if (disposed) return
    const now = Date.now()
    const last = warnings.get(message)
    if (last !== undefined && now - last < WARN_INTERVAL_MS) return
    warnings.set(message, now)
    ctx.logger.warn(`[dsh-web-enhance] Codex 额度: ${message}`)
  }

  const flush = (): void => {
    if (disposed || settings === undefined || publishing !== null || desired === undefined) return
    const writer = settings
    let failedRevision = -1
    publishing = (async () => {
      while (!disposed && desired !== undefined) {
        const candidate = desired
        const revision = desiredRevision
        const signature = codexQuotaSignature(candidate)
        if (signature !== writtenSignature) {
          try {
            await writer.update(ENTRY_ID, { [CODEX_QUOTA_FIELD]: candidate }, undefined)
          } catch {
            // 失败不记成已写入。旧写入在途时若发生换号/删除,必须立即
            // 继续排空新的 null,不能因旧写失败把清空留到下次模型调用。
            warn('宿主缓存写入失败,保留最新待写载荷以供重试')
            failedRevision = revision
            if (revision !== desiredRevision) continue
            if (candidate === null) {
              const delay = CLEAR_RETRY_DELAYS_MS[clearRetryCount]
              if (delay === undefined) {
                warn('旧账号缓存清空多次失败,已停止自动重试;请检查宿主settings写入能力')
              } else if (clearRetryTimer === null) {
                clearRetryCount += 1
                clearRetryTimer = setTimeout(() => {
                  clearRetryTimer = null
                  // 后来的新账号载荷会改变 revision;重试只能修复当时的清空,
                  // 不得把已经发布的新账号数据再次覆盖为 null。
                  if (!disposed && desired === null && revision === desiredRevision) flush()
                }, delay)
              }
            }
            return
          }
          writtenSignature = signature
        }
        if (revision === desiredRevision) desired = undefined
      }
    })().finally(() => {
      publishing = null
      // 覆盖队列结束到 finally 微任务之间恰好到达的新写入;同一失败版本
      // 不原地自旋,只有更新的需求才立即再试,避免持续故障打爆 settings。
      if (!disposed && desired !== undefined && desiredRevision !== failedRevision) flush()
    })
  }

  const publish = (payload: CodexQuotaPayload | null): void => {
    if (disposed) return
    if (clearRetryTimer !== null) clearTimeout(clearRetryTimer)
    clearRetryTimer = null
    clearRetryCount = 0
    desired = payload
    desiredRevision += 1
    flush()
  }

  /** 拒绝沿用来源不明的旧快照:重启/重载后不知道它属于哪个账号。 */
  const initial = typeof config === 'object' && config !== null
    ? (config as Record<string, unknown>)[CODEX_QUOTA_FIELD]
    : undefined
  if (initial !== undefined && initial !== null) publish(null)

  ctx.inject(['settings'], (scope) => {
    if (disposed) return
    settings = (scope as unknown as { settings?: CodexSettings }).settings
    flush()
  })
  ctx.inject(['credentials'], (scope) => {
    if (disposed) return
    credentials = (scope as unknown as { credentials?: CodexCredentials }).credentials
    // 服务迟到不是一次失败的外呼,不能被先前「无服务」的最小间隔挡住。
    if (activeStreams > 0) {
      lastFetchAt = -Infinity
      if (inFlight !== null) retryAfterFlight = true
      else requestFetch()
    }
  })

  const fetchAndPublish = async (epoch: number): Promise<void> => {
    const reader = credentials
    if (reader?.readRecord === undefined) {
      warn('宿主未提供 Codex 结构化凭据读取能力')
      return
    }
    const auth = codexQuotaAuth(await reader.readRecord(CODEX_CREDENTIAL_KEY), Date.now())
    if (disposed || epoch !== generation) return
    if (auth === null) {
      accountId = null
      publish(null)
      warn('没有可用的 Codex 订阅登录或登录已过期;额度保持未知,刷新由模型适配器负责')
      return
    }
    if (accountId !== null && accountId !== auth.accountId) publish(null)
    accountId = auth.accountId
    const abort = new AbortController()
    controller = abort
    // 超时必须覆盖 json() 读取,不能只等到收到响应头就清表。
    const timeout = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS)
    try {
      const response = await fetch(CODEX_QUOTA_URL, {
        headers: {
          authorization: `Bearer ${auth.access}`,
          'chatgpt-account-id': auth.accountId,
          accept: 'application/json',
          'user-agent': 'codex-cli',
        },
        redirect: 'error',
        signal: abort.signal,
      })
      if (disposed || epoch !== generation) return
      abort.signal.throwIfAborted()
      if (!response.ok) {
        // 不把服务端错误正文带进日志,只给足够排查的 HTTP 状态码。
        warn(`官方用量接口返回 HTTP ${response.status},保持上次采样`)
        return
      }
      const payload = normalizeCodexQuota(await response.json(), Date.now())
      if (disposed || epoch !== generation) return
      abort.signal.throwIfAborted()
      if (payload === null) {
        warn('官方用量接口没有有效的 5h/周窗口,保持上次采样')
        return
      }
      // readRecord 是单例快照,重读一次防止读请求期间凭据被删除/换号。
      // token 在同一账号下正常刷新不影响额度口径,不擅自接管 OAuth 刷新。
      const current = codexQuotaAuth(await reader.readRecord(CODEX_CREDENTIAL_KEY), Date.now())
      if (disposed || epoch !== generation) return
      if (current === null || current.accountId !== auth.accountId) {
        accountId = null
        publish(null)
        return
      }
      publish(payload)
    } finally {
      clearTimeout(timeout)
      if (controller === abort) controller = null
    }
  }

  function requestFetch(): void {
    if (disposed) return
    // 多会话/子代理共用一份账号额度。一次请求未完成时不排队定时 tick,
    // 同时用最小间隔抑制短模型调用在 start/end 两端制造密集外呼。
    if (inFlight !== null || Date.now() - lastFetchAt < MIN_FETCH_GAP_MS) return
    lastFetchAt = Date.now()
    const epoch = generation
    inFlight = fetchAndPublish(epoch).catch(() => {
      if (!disposed && epoch === generation) warn('采集失败或超时,保持上次采样;不会影响模型调用')
    }).finally(() => {
      inFlight = null
      if (!disposed && retryAfterFlight) {
        retryAfterFlight = false
        if (activeStreams > 0) requestFetch()
      }
    })
  }

  ctx.effect(() => {
    ctx.on('llm/stream', (options, next) => {
      if (options.provider !== CODEX_PROVIDER) return next()
      return (async function* (): AsyncGenerator<unknown, void, void> {
        // 开始计数放在生成器真正被消费时,未消费的迭代器不能泄漏定时器。
        if (disposed) { yield* next(); return }
        activeStreams += 1
        if (timer === null) timer = setInterval(requestFetch, FETCH_INTERVAL_MS)
        requestFetch()
        try {
          yield* next()
        } finally {
          activeStreams = Math.max(0, activeStreams - 1)
          if (activeStreams === 0) {
            if (timer !== null) clearInterval(timer)
            timer = null
            // 与 GLM 一样,末尾补采仍受 15s 最小间隔约束,不绕过去打爆接口。
            requestFetch()
          }
        }
      })()
    }, { global: true })

    ctx.on('credentials/record-updated', (key) => {
      if (key !== CODEX_CREDENTIAL_KEY || disposed) return
      generation += 1
      accountId = null
      lastFetchAt = -Infinity
      // 不读取或写回 refresh token;所有凭据更新(含删除/重新登录)都先撤下
      // 旧快照并废弃旧请求,避免一个用户的额度被误显示成另一个用户的额度。
      controller?.abort()
      publish(null)
      if (inFlight !== null) retryAfterFlight = true
      else if (activeStreams > 0) requestFetch()
    }, { global: true })

    return () => {
      disposed = true
      generation += 1
      if (timer !== null) clearInterval(timer)
      timer = null
      controller?.abort()
      controller = null
      if (clearRetryTimer !== null) clearTimeout(clearRetryTimer)
      clearRetryTimer = null
      activeStreams = 0
      retryAfterFlight = false
      desired = undefined
    }
  }, 'dsh-web-enhance: codex quota trigger')
}
