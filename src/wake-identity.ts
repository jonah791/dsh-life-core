/**
 * wake-identity.ts — 一次性投递身份与确认的纯判定/迁移（v0.3.0）
 *
 * 事故（2026-12 复核）：v0.2.1 的 index.ts `session/event` 对**任何**
 * `source.kind === 'dsh-life-core'` 的 user/message 都调 `markSelfTurnDone`。
 * 但同一个 kind 还被每小时存在注入（inject.ts）与睡眠到期唤醒（sleep.ts）共用
 * ⇒ 转身里注入消息被 append 时就清掉 `pendingWakeAt`、刷新在场证据并归零停摆痕迹，
 * 产生「投递已被执行」的假确认；旧投递迟到也能清掉新 pending。
 *
 * 契约：
 *   1. 三个生产者共用一个 source 类型（本文件是**唯一**的类型声明处）：
 *      `{ kind: 'dsh-life-core', purpose, deliveryId? }`——purpose 必填，deliveryId 仅
 *      self-turn 每次**实际发送尝试**携带且每次新生成（randomUUID）。
 *   2. 确认只在 `user/message` 事件同时精确匹配 active pending 的
 *      purpose='self-turn'、deliveryId、宿主 data.id（messageId）、sessionId 时发生，
 *      且只移除该条、只做一次健康副作用。正文前缀永不参与判定。
 *   3. 确认的含义：该消息已被宿主 step 认领并**写入会话日志、进入本轮**（宿主在
 *      buildRequest 之前 append user/message 并派发 session/event）。它**不**证明
 *      模型请求已发出/模型已读/已产出——不得写成「模型已消费/已完成」。
 *   4. 旧被替代 ID、重复同 ID、legacy（只有 pendingWakeAt）、缺字段/错 session/
 *      错 messageId、source 丢失或被改写 → 一律不确认当前 pending。
 *   5. **全局至多一条 active self-turn pending**：任何新尝试替代全部旧条目（含异会话），
 *      旧 ID 迟到永远无法确认新尝试；纯确认函数对人工脏列表仍只移除匹配的一条。
 *   6. 无匹配时只有「非 queued 且超时」（wake-ack.ts 的 decideWakeAck）→ missed → 新 ID 重试；
 *      仍合法排在运行中 agent 的 durable inbox 的条目由 queuedSelfTurnDeliveryIds 观测为
 *      queued（不算 missed，但也**不是确认**、不清 pending）。
 *
 * 本模块无 IO、无时钟：只接收观测值/待写值，便于离线单测与尸体测试。
 */
import { randomUUID } from 'node:crypto'
import type { LifeState, PendingWake } from './state.ts'
import { PACE_HEALTHY } from './pace.ts'

export type LifeCoreMessagePurpose = 'self-turn' | 'sleep-wake' | 'existence-inject'

/** 本插件写出的唯一消息 source 类型（purpose 必填；deliveryId 仅 self-turn 投递携带）。 */
export interface LifeCoreMessageSource {
  readonly kind: 'dsh-life-core'
  readonly purpose: LifeCoreMessagePurpose
  readonly deliveryId?: string
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-life-core': LifeCoreMessageSource
  }
}

/** 一个目标会话的待确认投递（本轮实际发送的新尝试会把该会话的旧条目替代掉）。 */
export type PendingSelfTurn = PendingWake

/** 每次实际发送尝试生成新的随机一次性投递 ID。 */
export function newDeliveryId(): string {
  return randomUUID()
}

/** self-turn 唤醒消息 source（deliveryId 必填）。 */
export function selfTurnMessageSource(deliveryId: string): LifeCoreMessageSource {
  return { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId }
}

/** 睡眠到期唤醒 source：带 purpose、不带 deliveryId——永远不确认 self-turn pending。 */
export function sleepWakeMessageSource(): LifeCoreMessageSource {
  return { kind: 'dsh-life-core', purpose: 'sleep-wake' }
}

/** 每小时存在注入 source：带 purpose、不带 deliveryId——永远不确认 self-turn pending。 */
export function existenceInjectMessageSource(): LifeCoreMessageSource {
  return { kind: 'dsh-life-core', purpose: 'existence-inject' }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 纯匹配：只认精确的 self-turn 投递确认。
 *
 * 要求：event.type === 'user/message'；data 与 source 为对象；
 * source.kind === 'dsh-life-core'；source.purpose === 'self-turn'；
 * source.deliveryId 非空字符串；data.id 非空字符串；sessionId 非空字符串；
 * 且 active pending 里**恰好一条** purpose='self-turn'、deliveryId、messageId、sessionId
 * 全部相等（歧义/重复记录一律保守拒绝）。
 *
 * @param event - 宿主 session/event 的原始事件（真实形状：{type, data: UserMessage}）
 * @param sessionId - 触发事件的会话 id（session.id）
 * @param pendingWakes - 当前 active pending 列表
 * @returns 命中的 pending 条目；不匹配返回 null
 */
export function matchSelfTurnConfirmation(
  event: unknown,
  sessionId: string,
  pendingWakes: readonly PendingWake[],
): PendingWake | null {
  if (!isRecord(event) || event.type !== 'user/message') return null
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null
  const data = event.data
  if (!isRecord(data)) return null
  const source = data.source
  if (!isRecord(source)) return null
  if (source.kind !== 'dsh-life-core' || source.purpose !== 'self-turn') return null
  const deliveryId = source.deliveryId
  if (typeof deliveryId !== 'string' || deliveryId.length === 0) return null
  const messageId = data.id
  if (typeof messageId !== 'string' || messageId.length === 0) return null
  const candidates = pendingWakes.filter((p) =>
    p.purpose === 'self-turn'
    && p.deliveryId === deliveryId
    && p.messageId === messageId
    && p.sessionId === sessionId)
  return candidates.length === 1 ? candidates[0] ?? null : null
}

/** 兼容镜像 `pendingWakeAt` 的取值：active 列表里最新的 sentAt；空列表 = ''。 */
export function latestPendingSentAt(pendingWakes: readonly PendingWake[]): string {
  let best = ''
  let bestMs = Number.NEGATIVE_INFINITY
  for (const p of pendingWakes) {
    const ms = Date.parse(p.sentAt)
    if (!Number.isNaN(ms) && ms > bestMs) {
      best = p.sentAt
      bestMs = ms
    }
  }
  return best
}

/** 下一次尝试序号（全局单 active：已有 active 尝试则 +1，否则 1）。 */
export function nextAttemptNumber(pendingWakes: readonly PendingWake[]): number {
  let max = 0
  for (const p of pendingWakes) {
    if (Number.isFinite(p.attempt) && p.attempt > max) max = p.attempt
  }
  return max + 1
}

/**
 * 登记一次新的 self-turn 发送尝试（纯状态迁移，不落盘）：
 * **全局至多一条 active**——新尝试直接替代全部旧条目（不再允许异会话并存：否则旧会话的
 * pending 被 cancel/会话消失后，paceTimer 会因它永久超时向当前唯一 main 反复重发）。
 * `pendingWakeAt` 兼容镜像同步为新尝试的 sentAt。
 */
export function registerPendingAttempt(
  state: Pick<LifeState, 'pendingWakes' | 'pendingWakeAt'>,
  entry: PendingWake,
): void {
  state.pendingWakes = [entry]
  state.pendingWakeAt = latestPendingSentAt(state.pendingWakes)
}

/** 消息是否仍在某个 agent 的 durable inbox 队列（nextTurn/nextStep）里——按宿主 message.id 认。 */
export function isMessageInAgentInbox(agent: unknown, messageId: string): boolean {
  if (typeof messageId !== 'string' || messageId.length === 0) return false
  if (!isRecord(agent)) return false
  const inbox = agent.inbox
  if (!isRecord(inbox)) return false
  for (const queue of [inbox.nextTurn, inbox.nextStep]) {
    if (!Array.isArray(queue)) continue
    if (queue.some((m) => isRecord(m) && m.id === messageId)) return true
  }
  return false
}

function agentIdOf(agent: unknown): string {
  if (!isRecord(agent)) return ''
  if (typeof agent.id === 'string' && agent.id.length > 0) return agent.id
  const session = agent.session
  if (isRecord(session) && typeof session.id === 'string') return session.id
  return ''
}

/**
 * 仍需等待的 queued 投递 id 列表（非确认观测，供 decideWakeAck 判 missed 时排除）：
 * 对每个 pending 找 `sessionId` 对应 agent；**仅当 `agent.status === 'running'` 且该 pending
 * 的 `messageId` 仍出现在 `agent.inbox.nextTurn` 或 `nextStep` 中**才算 queued。
 * agent 不存在 / status 非 running（如 idle 卡死队列）/ 消息不在队列 → 不 queued，照常按超时判 missed。
 * 没有有效 deliveryId 的条目（含 legacy）永不 queued。
 *
 * @param pendingWakes - 当前 active pending 列表
 * @param agents - 当前可见 agent 列表（宿主 AgentRegistry.list() 形状：{id,status,inbox:{nextTurn,nextStep}}）
 * @returns queued 条目的 deliveryId（顺序与 pendingWakes 一致，去重由调用方按 pending 唯一 id 保证）
 */
export function queuedSelfTurnDeliveryIds(
  pendingWakes: readonly PendingWake[],
  agents: readonly unknown[],
): string[] {
  const list = Array.isArray(agents) ? agents : []
  const queued: string[] = []
  for (const p of pendingWakes) {
    if (typeof p.deliveryId !== 'string' || p.deliveryId.length === 0) continue
    const waiting = list.some((agent) =>
      isRecord(agent)
      && agent.status === 'running'
      && agentIdOf(agent) === p.sessionId
      && isMessageInAgentInbox(agent, p.messageId))
    if (waiting) queued.push(p.deliveryId)
  }
  return queued
}

/** 兼容镜像重算（只在结构化列表变更后调用；legacy 场景列表为空时由调用方决定是否清）。 */
export function syncPendingMirror(state: Pick<LifeState, 'pendingWakes' | 'pendingWakeAt'>): void {
  state.pendingWakeAt = latestPendingSentAt(state.pendingWakes)
}

/**
 * 纯确认迁移：匹配成功才移除该条、重算镜像并执行一次健康副作用：
 *   idleMinutes = 0；lastActiveAt = nowIso；paceSkipStreak/paceStalledAt/paceLastSkipReason 归零。
 * 不追加时间线、不写盘（由调用方各做一次）。返回被确认的条目；未匹配返回 null 且不改任何字段。
 */
export function confirmSelfTurnDelivery(
  state: Pick<LifeState, 'pendingWakes' | 'pendingWakeAt' | 'idleMinutes' | 'lastActiveAt' | 'paceSkipStreak' | 'paceStalledAt' | 'paceLastSkipReason'>,
  event: unknown,
  sessionId: string,
  nowIso: string,
): PendingWake | null {
  const matched = matchSelfTurnConfirmation(event, sessionId, state.pendingWakes)
  if (matched === null) return null
  // 只移除精确命中的那一条（人工脏列表里即便另有同 deliveryId 的其他条目也不连带删）
  state.pendingWakes = state.pendingWakes.filter((p) => p !== matched)
  // 结构化列表清空即意味着没有待确认；旧 legacy 早已被这次新尝试替代，不做回退
  state.pendingWakeAt = latestPendingSentAt(state.pendingWakes)
  state.idleMinutes = 0
  state.lastActiveAt = nowIso
  state.paceSkipStreak = PACE_HEALTHY.paceSkipStreak
  state.paceStalledAt = PACE_HEALTHY.paceStalledAt
  state.paceLastSkipReason = PACE_HEALTHY.paceLastSkipReason
  return matched
}
