/**
 * Codex 额度徽章：沿用 GLM 的 ctx 注入、settings.describe、Tooltip 与价格行样式。
 * 浏览器只读宿主缓存，不接触 OAuth 凭据，也不向 Codex 发外部查询。
 */
import { useEffect, useRef, useState } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { CodexQuotaPayload } from '../codex-quota'
import { extractCodexPayload, formatCodexBadge, formatCodexTooltip } from './codex-quota-format'
import { namespacesOf } from './quota-format'

const POLL_INTERVAL_MS = 5_000
/** describe 没有隐含超时；沿用 5s 时钟在达到等待上限后显式标记失败。 */
const DESCRIBE_TIMEOUT_MS = 15_000
const TIMEOUT_ERROR = 'settings.describe 等待超过15秒（timeout），无法确认最新用量'

/** 与现有 GLM 一样只声明消费的 remote 形状，不新增 cordis 硬依赖。 */
interface DescribeOutcome {
  ok: boolean
  value?: unknown
  error?: unknown
}

interface CodexQuotaClientContext {
  remote?: { settings?: { describe(): Promise<DescribeOutcome> } }
}

/** 请求身份与起始时刻必须跨 effect 保留，active 切换不能重新获得15秒预算。 */
interface DescribeRequest {
  promise: Promise<DescribeOutcome>
  startedAt: number
  timedOut: boolean
}

interface DescribeTracker {
  request: DescribeRequest | null
  /** 超时请求已结束也先保留失败标记，直到后续新请求给出结果。 */
  timeoutStartedAt: number | null
}

/** 只标记超时，不取消/释放在途请求；describe 不支持 abort，释放后会无限叠发。 */
function noteTimeout(tracker: DescribeTracker, request: DescribeRequest, now: number): boolean {
  if (now - request.startedAt >= DESCRIBE_TIMEOUT_MS) request.timedOut = true
  if (request.timedOut) tracker.timeoutStartedAt = request.startedAt
  return request.timedOut
}

let clientCtx: CodexQuotaClientContext | undefined

/** apply() 传入的 remote 已在 index.tsx 的 inject 中声明，缺服务时安全降级。 */
export function setCodexQuotaClientCtx(ctx: CodexQuotaClientContext): void {
  clientCtx = ctx
}

type QuotaStatus = 'loading' | 'ready' | 'no-payload' | 'unavailable' | 'error'

interface CodexQuotaState {
  payload: CodexQuotaPayload | null
  status: QuotaStatus
  describeOk: boolean | null
  error: string | null
  now: number
}

/** 诊断读取也必须兜底：老宿主/服务迟到都不能让诊断路径导致整页崩溃。 */
function remoteReady(): boolean {
  try {
    return typeof clientCtx?.remote?.settings?.describe === 'function'
  } catch {
    return false
  }
}

function publishDiagnostic(active: boolean, state: CodexQuotaState, tracker: DescribeTracker): void {
  try {
    document.documentElement.dataset.dshWebeCodexQuota = JSON.stringify({
      active,
      remoteReady: remoteReady(),
      status: state.status,
      describeOk: state.describeOk,
      hasPayload: state.payload !== null,
      payloadAgeMs: state.payload === null ? null : state.now - state.payload.fetchedAt,
      pendingStartedAt: tracker.request?.startedAt ?? null,
      pendingAgeMs: tracker.request === null ? null : state.now - tracker.request.startedAt,
      timedOut: tracker.timeoutStartedAt !== null,
      error: state.error,
    })
  } catch {
    // 非浏览器探针或文档已销毁时忽略；诊断不是额度功能的前置条件。
  }
}

/** 折叠式 RPC 失败通常携带 message，保留它比一律显示 [object Object] 更可排查。 */
function errorText(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return String(error)
}

/**
 * 只在 Codex 徽章 active 时轮询。每个 hook 用 ref 共享在途请求及超时记录，
 * active 切换/React 重跑 effect 不会叠发 RPC 或重置15秒等待预算。每个 effect
 * 的 disposed 独立阻止旧请求回写；5s 时钟同时推进重置展示与超时诊断。
 * 超时不丢掉在途锁，迟到响应不可恢复 ready，只能等待后续新请求给出结果。
 */
export function useCodexQuotaView(active: boolean): CodexQuotaState {
  const [state, setState] = useState<CodexQuotaState>(() => ({
    payload: null, status: 'loading', describeOk: null, error: null, now: Date.now(),
  }))
  const trackerRef = useRef<DescribeTracker>({ request: null, timeoutStartedAt: null })

  useEffect(() => {
    if (!active) return
    let disposed = false
    const tracker = trackerRef.current
    const showTimeout = (now: number): void => {
      if (!disposed) setState((prev) => ({
        ...prev, status: 'error', describeOk: false, error: TIMEOUT_ERROR, now,
      }))
    }
    const advanceClock = (): void => {
      if (disposed) return
      const now = Date.now()
      if (tracker.request !== null) noteTimeout(tracker, tracker.request, now)
      if (tracker.timeoutStartedAt !== null) showTimeout(now)
      else setState((prev) => ({ ...prev, now }))
    }
    // 同一 effect 不为尚未完成的请求反复挂 await；新的 effect 则接续同一请求。
    let pulling = false
    const pull = async (): Promise<void> => {
      if (disposed || pulling) return
      pulling = true
      let request: DescribeRequest | null = null
      try {
        request = tracker.request
        if (request === null) {
          const settings = clientCtx?.remote?.settings
          if (settings === undefined || typeof settings.describe !== 'function') {
            if (!disposed) setState((prev) => ({
              ...prev, status: 'unavailable', describeOk: null, error: '宿主额度服务未就绪', now: Date.now(),
            }))
            return
          }
          const startedAt = Date.now()
          request = { promise: settings.describe(), startedAt, timedOut: false }
          tracker.request = request
        }
        let outcome: DescribeOutcome
        try {
          outcome = await request.promise
        } finally {
          // 超时本身不能释放锁；只有原 Promise 真实结束才能允许下一个5s tick重试。
          if (tracker.request === request) tracker.request = null
        }
        // 即使 inactive 时没有 tick，迟到完成仍按最初起始时刻判定；失败标记放
        // ref 中保留到重新 active，disposed 的 effect 只改记录、绝不 setState。
        const timedOut = noteTimeout(tracker, request, Date.now())
        if (disposed) return
        if (timedOut) { showTimeout(Date.now()); return }
        tracker.timeoutStartedAt = null
        if (outcome.ok) {
          // null 是宿主换号/删除凭据时的清空信号。成功 RPC 不沿用旧账号缓存；
          // 坏载荷也按无有效数据处理，只有 RPC 本身失败才保留最后一次有效值。
          const payload = extractCodexPayload(namespacesOf(outcome.value))
          setState({
            payload,
            status: payload === null ? 'no-payload' : 'ready',
            describeOk: true,
            error: payload === null ? '宿主暂无有效 Codex 额度数据（字段为空、缺失或校验失败）' : null,
            now: Date.now(),
          })
        } else {
          setState((prev) => ({
            ...prev, status: 'error', describeOk: false,
            error: errorText(outcome.error ?? 'settings.describe 返回失败'), now: Date.now(),
          }))
        }
      } catch (error) {
        const timedOut = request !== null && noteTimeout(tracker, request, Date.now())
        if (disposed) return
        if (timedOut) { showTimeout(Date.now()); return }
        tracker.timeoutStartedAt = null
        setState((prev) => ({
          ...prev, status: 'error', describeOk: false, error: errorText(error), now: Date.now(),
        }))
      } finally {
        pulling = false
      }
    }
    // 重新 active 时立即检查原请求的年龄，不能让切换再多获得15秒等待预算。
    advanceClock()
    void pull()
    const timer = setInterval(() => {
      advanceClock()
      void pull()
    }, POLL_INTERVAL_MS)
    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [active])

  // 独立 effect 与现有价格行/GLM 诊断一致，不在渲染期写 DOM。卸载后留下
  // active=false，避免最后一条诊断还误导为正在轮询；不对卸载组件 setState。
  useEffect(() => {
    publishDiagnostic(active, state, trackerRef.current)
    return () => publishDiagnostic(false, state, trackerRef.current)
  }, [active, state])

  return state
}

/** 失败必须在徽章上可见，完整原因放 tooltip 与 dataset，避免悄悄展示旧值。 */
function statusLabel(state: CodexQuotaState): string {
  switch (state.status) {
    case 'loading': return '读取中'
    case 'ready': return ''
    case 'no-payload': return '暂无数据'
    case 'unavailable': return '服务未就绪'
    case 'error': return '更新失败'
  }
}

/** 同一 composer.dock 内按最近 provider 门控，与 GLM/DeepSeek 互斥。 */
export function CodexQuotaBadge({ active }: { active: boolean }) {
  const state = useCodexQuotaView(active)
  if (!active) return null
  const status = statusLabel(state)
  const label = [
    formatCodexTooltip(state.payload, state.now),
    status === '' ? null : `读取状态：${status}${state.error === null ? '' : `（${state.error}）`}`,
    state.status !== 'ready' && state.payload !== null ? '当前百分比为上次成功读取的缓存，未能确认最新用量。' : null,
  ].filter((line): line is string => line !== null).join('\n')
  // 官方 dock 契约要求 fixed 弹层挂到 body,避开 composer 的 will-change 定位容器。
  return (
    <Tooltip label={label} side="top" delayMs={500} portal>
      <span className="dsh-webe-cost" data-codex-quota-status={state.status}>
        {formatCodexBadge(state.payload?.windows ?? [], state.now)}{status === '' ? '' : ` · ${status}`}
      </span>
    </Tooltip>
  )
}
