/**
 * Codex 额度的纯校验与展示函数。
 *
 * 沿用 GLM 的拆分方式：React/remote 装配留在 codex-quota.tsx，纯函数
 * 可由离线探针用 esbuild.transform 在内存中加载，不依赖浏览器或构建产物。
 */
import type { CodexQuotaPayload, CodexQuotaWindow } from '../codex-quota'
import { formatDuration, windowElapsedPercent } from './quota-format'

/** 额度属于账号而非模型；普通 OpenAI/gpt 路由不能据模型名推断为 Codex。 */
export function isCodexRoute(provider: string | undefined): boolean {
  return provider === 'openai-codex'
}

/** 只接受普通对象形状，避免 settings 的坏数组/null 使读取路径抛错。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 有限数仍可能超出 Date 范围；先拒绝，不能把 NaN 日期放进 tooltip。 */
function isTimestamp(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= 0
    && value <= 8_640_000_000_000_000
}

/**
 * 读取 describe 的 web-enhance.value.codexQuota，与 GLM 使用同一 settings
 * 外层契约。整包严格校验：不能用钳制、补默认值或静默选第一条的方式把坏
 * 百分比/重复窗口变成可信用量。宿主主动写 null（换号/删除凭据）也返回 null，
 * 成功的 describe 必须据此清空旧账号数据，而不是继续展示旧缓存。
 */
export function extractCodexPayload(descriptors: readonly unknown[] | undefined): CodexQuotaPayload | null {
  const row = descriptors?.find((entry) => isRecord(entry) && entry.ns === 'web-enhance')
  if (!isRecord(row) || !isRecord(row.value) || !isRecord(row.value.codexQuota)) return null
  const raw = row.value.codexQuota
  if (raw.version !== 1 || !isTimestamp(raw.fetchedAt)) return null
  if (raw.planType !== null && typeof raw.planType !== 'string') return null
  // 宿主没有有效窗口时写 null，空数组不应伪装成 ready 且两窗皆未知的载荷。
  if (!Array.isArray(raw.windows) || raw.windows.length === 0) return null

  const windows: CodexQuotaWindow[] = []
  const seen = new Set<CodexQuotaWindow['kind']>()
  for (const candidate of raw.windows) {
    if (!isRecord(candidate)) return null
    const { kind, windowMs, resetMs, usedPercent } = candidate
    if (kind !== 'short' && kind !== 'week') return null
    // 窗口按真实时长归类，绝不能把 primary 的位置当作「5h」；同时核对
    // kind/时长，避免未来接口漂移时把其它短窗错标成已确认的 5h 额度。
    const expectedMs = kind === 'short' ? 18_000_000 : 604_800_000
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs)
      || windowMs !== expectedMs || seen.has(kind)) return null
    if (resetMs !== null && !isTimestamp(resetMs)) return null
    if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)
      || usedPercent < 0 || usedPercent > 100) return null
    windows.push({ kind, windowMs, resetMs, usedPercent })
    seen.add(kind)
  }
  return { version: 1, fetchedAt: raw.fetchedAt, planType: raw.planType, windows }
}

/** 与时间已过比例同方向:直接显示服务端已使用百分比,不再换算剩余量。 */
function formatWindowBadge(label: string, window: CodexQuotaWindow | undefined, now: number): string {
  if (window === undefined) return `${label}已使用—`
  if (window.resetMs !== null && window.resetMs <= now) return `${label}待更新`
  return `${label}已使用${Math.round(window.usedPercent)}%`
}

/**
 * 与 GLM 一致,用服务端的重置点减去窗口时长得到本窗口起点,计算已过时间。
 * 缺重置点时不假设周一/订阅日;超过重置点只钳到100%,不擅自开始下一周。
 */
function weeklyElapsedPercent(week: CodexQuotaWindow | undefined, now: number): number | null {
  if (week === undefined || week.resetMs === null) return null
  return windowElapsedPercent({ startMs: week.resetMs - week.windowMs, windowMs: week.windowMs }, now)
}

/** 两个额度窗口各占一段,已知周重置点时紧跟 GLM 同口径的周窗口时间进度。 */
export function formatCodexBadge(windows: readonly CodexQuotaWindow[], now: number): string {
  const week = windows.find((window) => window.kind === 'week')
  const segments = [
    'Codex',
    formatWindowBadge('5h', windows.find((window) => window.kind === 'short'), now),
    formatWindowBadge('周', week, now),
  ]
  const elapsed = weeklyElapsedPercent(week, now)
  if (elapsed !== null) segments.push(`周窗口${elapsed}%`)
  return segments.join(' · ')
}

/** 使用浏览器本地日期时间，包含日期，避免周重置点只有时分秒导致歧义。 */
export function formatCodexDateTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 悬浮提示优先给「还需多久重置」;每个窗口独立计算,绝不因到点就假设额度归零。 */
function formatWindowDetail(label: string, window: CodexQuotaWindow | undefined, now: number): string {
  if (window === undefined) return `${label}额度距重置：接口未提供，已使用—`
  const used = `${Math.round(window.usedPercent)}%`
  if (window.resetMs === null) return `${label}额度距重置：重置时间未提供，已使用${used}`
  const reset = formatCodexDateTime(window.resetMs)
  if (window.resetMs <= now) return `${label}额度距重置：重置时间已到，待更新（缓存已使用${used}）；原重置于 ${reset}`
  const duration = window.resetMs - now < 60_000 ? '不足1分' : formatDuration(window.resetMs - now)
  return `${label}额度距重置：${duration}；重置于 ${reset}；已使用${used}`
}

/** 悬浮明细明确缓存来源；刷新本地 settings 不等于向 Codex 实时查询余额。 */
export function formatCodexTooltip(payload: CodexQuotaPayload | null, now: number): string {
  const windows = payload?.windows ?? []
  const plan = payload?.planType ? `（${payload.planType}）` : ''
  const elapsed = weeklyElapsedPercent(windows.find((window) => window.kind === 'week'), now)
  return [
    `Codex${plan} · 账号级额度`,
    // 周重置倒计时放最前,鼠标停留时不必在其它信息中寻找剩余时长。
    formatWindowDetail('周', windows.find((window) => window.kind === 'week'), now),
    formatWindowDetail('5h', windows.find((window) => window.kind === 'short'), now),
    elapsed === null ? null : `周窗口已过 ${elapsed}%（时间进度，非额度使用比例）`,
    payload === null ? '数据更新时间：尚无有效数据' : `数据更新时间：${formatCodexDateTime(payload.fetchedAt)}`,
    '缓存数据：每5秒仅读取宿主缓存，并非实时用量；到达重置时间后须等待新的额度数据。',
  ].filter((line): line is string => line !== null).join('\n')
}
