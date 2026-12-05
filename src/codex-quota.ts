/**
 * Codex 订阅额度的纯数据层:服务端已用百分比是唯一事实来源,不按 token 估算。
 *
 * 2026-12-05 使用当前 DSH 的 OAuth 登录实测 GET /backend-api/wham/usage:
 * primary_window 实际是 604800 秒的周窗口,secondary_window 为 null。因此
 * primary/secondary 只是槽位,不能分别写死成「5h/周」,必须按窗口时长认领。
 * 本模块不做 I/O,也不把 access/accountId 等私有认证字段带入公开载荷。
 */

/** 与宿主内置 openai-codex 路由对应,不能仅凭 GPT 模型名认定是订阅。 */
export const CODEX_PROVIDER = 'openai-codex'
/** 凭据归属/地址来自 dsh-llm-pi-ai 的 recordKeyFor,不是环境变量引用名。 */
export const CODEX_CREDENTIAL_KEY = 'llm-pi-ai/openai-codex'
export const CODEX_QUOTA_FIELD = 'codexQuota'
/** 固定官方端点,禁止跟随重定向,避免把订阅凭据发送给其它来源。 */
export const CODEX_QUOTA_URL = 'https://chatgpt.com/backend-api/wham/usage'

export interface CodexQuotaWindow {
  kind: 'short' | 'week'
  windowMs: number
  /** 服务端没有提供重置时间时为 null,不能用本地时钟猜出一个窗口。 */
  resetMs: number | null
  usedPercent: number
}

/** 这是唯一可以写入 settings、进入浏览器的 Codex 数据形状。 */
export interface CodexQuotaPayload {
  version: 1
  /** 本载荷实际采样时刻;内容没变时不为刷新时间戳而重复改写 profile。 */
  fetchedAt: number
  planType: string | null
  windows: readonly CodexQuotaWindow[]
}

/** 仅宿主内存使用,绝不能序列化进 settings 或日志。 */
export interface CodexQuotaAuth {
  access: string
  accountId: string
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** 严格认领已知窗口,未知时长不冒充 5h 或周。 */
export function codexWindowKind(seconds: unknown): CodexQuotaWindow['kind'] | null {
  if (seconds === 18_000) return 'short'
  if (seconds === 604_800) return 'week'
  return null
}

/**
 * 只读取 pi-ai 自己保存的 OAuth grant。过期时让模型适配器负责刷新,本插件
 * 不刷新/写回 refresh token,避免与适配器抢同一个一次性刷新凭据。
 */
export function codexQuotaAuth(value: unknown, now: number): CodexQuotaAuth | null {
  const stored = record(value)
  if (stored?.kind !== 'grant') return null
  const grant = record(stored.payload)
  if (grant?.type !== 'oauth' || typeof grant.access !== 'string' || grant.access.length === 0) return null
  if (!finite(grant.expires) || grant.expires <= now) return null
  if (typeof grant.accountId !== 'string' || grant.accountId.trim().length === 0) return null
  return { access: grant.access, accountId: grant.accountId }
}

/**
 * 只投影主 Codex 订阅的 rate_limit,不混入 code_review_rate_limit 或其它模型
 * 的独立额度。缺窗口不补零,缺百分比不当成 100% 剩余;重置点优先用绝对
 * reset_at,只有它缺失时才用服务端明确给出的 reset_after_seconds。
 */
export function normalizeCodexQuota(raw: unknown, fetchedAt: number): CodexQuotaPayload | null {
  if (!finite(fetchedAt) || fetchedAt <= 0 || fetchedAt > 8_640_000_000_000_000) return null
  const root = record(raw)
  const limits = record(root?.rate_limit)
  if (root === null || limits === null) return null
  const windows = new Map<CodexQuotaWindow['kind'], CodexQuotaWindow>()
  for (const slot of ['primary_window', 'secondary_window']) {
    const window = record(limits[slot])
    if (window === null) continue
    const kind = codexWindowKind(window.limit_window_seconds)
    if (kind === null || !finite(window.used_percent) || window.used_percent < 0 || window.used_percent > 100) continue
    // 同类窗口重复时不覆盖先前认领的窗口,也不把其中之一改成另一种窗口。
    if (windows.has(kind)) continue
    let resetMs: number | null = null
    if (finite(window.reset_at) && window.reset_at > 0 && window.reset_at * 1000 <= 8_640_000_000_000_000) {
      resetMs = window.reset_at * 1000
    } else if (finite(window.reset_after_seconds) && window.reset_after_seconds >= 0) {
      const relativeReset = fetchedAt + window.reset_after_seconds * 1000
      if (Number.isFinite(relativeReset) && relativeReset <= 8_640_000_000_000_000) resetMs = relativeReset
    }
    windows.set(kind, {
      kind,
      windowMs: kind === 'short' ? 18_000_000 : 604_800_000,
      resetMs,
      usedPercent: window.used_percent,
    })
  }
  if (windows.size === 0) return null
  return {
    version: 1,
    fetchedAt,
    planType: typeof root.plan_type === 'string' && root.plan_type.length > 0 ? root.plan_type : null,
    windows: [...windows.values()].sort((a, b) => a.windowMs - b.windowMs),
  }
}

/** 排除纯采样时间变化,其余展示字段变化或清空缓存都需要真实写入。 */
export function codexQuotaSignature(payload: CodexQuotaPayload | null): string {
  if (payload === null) return 'null'
  return JSON.stringify([
    payload.version,
    payload.planType,
    payload.windows.map((window) => [window.kind, window.windowMs, window.resetMs, window.usedPercent]),
  ])
}
