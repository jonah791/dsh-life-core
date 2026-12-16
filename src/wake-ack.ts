/**
 * wake-ack.ts — 「唤醒投递之后，它真的进入会话了吗」的纯决策
 *
 * 2026-10-06 事故（t-9262ec22）：06:29 的自我感知圈**发出了唤醒但未被消费**，
 * 此后 3h04m 零重试、零告警、零跳过记录。取证（读 activate.ts 源码）显示这不是
 * 「自愈没写好」，而是**判据测了错的东西**——四处同源缺陷：
 *
 *   ① `activate.ts` 在 `agent.send(...)` 之后**立刻**写 `lastActiveAt` ⇒ 投递被当成在场
 *      ⇒ `absentMinutes()` 恒小 ⇒ `trulyAbsent` 恒假 ⇒ **永不告警**；
 *   ② 紧接着**清空** `paceSkipStreak` / `paceStalledAt` ⇒ 停摆痕迹被「未执行的投递」抹掉；
 *   ③ 同时写 `lastSelfTurnAt` ⇒ paceTimer 的周期闸门以为「刚圈过」⇒ 3 小时零重试；
 *   ④ 唯一能证明「这圈真跑了」的入口 `markSelfTurnDone` **全插件零调用点**
 *      ⇒ 「投递未被执行」这种失败形态在原理上**不可观测**。
 *
 * 2026-12 复核（v0.3.0）：后续接线只看 `source.kind === 'dsh-life-core'`，而同 kind 还被
 * 每小时存在注入/睡眠唤醒共用 ⇒ 任意同 kind 消息都清 `pendingWakeAt`（假确认）。
 * 另发现旧判据的「投递之后有任意在场证据就不算 missed」会让**其他消息活动**永久豁免
 * 一条未被确认的 self-turn 投递（假阴性）。自此：
 *   - 待确认记录结构化（state.pendingWakes，每条 = 一次实际发送尝试，带随机 deliveryId
 *     与宿主 messageId/sessionId）；判定/迁移在 wake-identity.ts；
 *   - missed **只**看每条 pending 自身是否超过 ackTimeoutMs 仍未获精确确认——
 *     不再读 lastActiveAt，也不接受「其他消息活动」作豁免；
 *   - **queued 观察**（v0.3.0 复审）：调用方可用 queuedSelfTurnDeliveryIds 标出「agent.status
 *     === 'running' 且消息仍在它的 durable inbox（nextTurn/nextStep）」的条目；这些条目
 *     仍未被确认（pending 不清、不算健康副作用），只是**不算 missed**——长 turn 期间合法
 *     排队不误报。agent 不存在/idle（队列卡死）/消息不在队列 → 不 queued，照常按超时 missed。
 *     legacy 无 messageId 永不豁免。
 *   - 确认 = 宿主已把 user/message 写入会话日志并进入本轮（step 已认领）——**不是**
 *     模型已消费/已完成；消息到达不冒充模型执行。
 *
 * 本模块把该判定抽成无 IO 的纯函数，便于离线单测与尸体测试。
 */

/**
 * 投递后多久未获确认即判「未进入会话」。
 *
 * 取 10 分钟的依据：paceTimer 的 tick 粒度是 5 分钟 ⇒ 超时必须 ≥ 2 个 tick 才能被稳定
 * 观察到（否则判定窗口与观察窗口错位，可能永远看不到 missed）。同时它必须显著小于
 * 一个感知周期（默认 60min），否则「判出 missed」时人早已静默一小时以上——见
 * tests/wake-ack.test.mjs 对 `WAKE_ACK_TIMEOUT_MS < cycleMinutes` 的断言守卫。
 */
export const WAKE_ACK_TIMEOUT_MS = 10 * 60_000

/** 判定输入里的单条待确认投递（结构化：来自 state.pendingWakes）。 */
export interface WakeAckPending {
  readonly deliveryId?: string
  readonly purpose?: string
  readonly sentAt: string
}

/** 唤醒确认判定输入（观测值；v0.3.0 起不再接收 lastActiveAt——泛在场不是投递确认）。 */
export interface WakeAckInput {
  /** 判定时刻（ms） */
  nowMs: number
  /**
   * 结构化待确认列表（self-turn 每次实际发送尝试一条）。
   * 非空时只看它；为空/缺省时才把 `pendingWakeAt` 当旧版 legacy 单槽读。
   */
  readonly pendingWakes?: readonly WakeAckPending[]
  /** 旧版单槽（兼容镜像/legacy pending）；仅在 pendingWakes 为空时作为 legacy 判定 */
  readonly pendingWakeAt?: string
  /** 投递后多久未确认即判未进入（ms） */
  readonly ackTimeoutMs: number
  /**
   * 仍合法排在运行中 agent 的 durable inbox 里的 deliveryId（观测值，来自
   * queuedSelfTurnDeliveryIds）。只豁免这些**带有效 deliveryId 的结构化条目**的 missed；
   * 它们状态仍是 pending（未确认、不清 pending）；legacy 单槽永不豁免。
   */
  readonly queuedDeliveryIds?: readonly string[]
}

/** 唤醒确认判定结果 */
export type WakeAckStatus =
  /** 无待确认投递，或时间戳全部非法（脏数据不误报） */
  | { kind: 'idle'; reason: string }
  /** 有活跃待确认、无未确认超时条目（全部未超时或 queued）——继续等（不是确认） */
  | { kind: 'pending'; waitedMs: number; pendingCount: number; queuedCount: number }
  /** 至少一条已投递超时且未获精确确认 ⇒ 该条未进入会话，响亮告警并触发重试（新 ID） */
  | { kind: 'missed'; waitedMs: number; alarm: string; pendingCount: number; queuedCount: number; missedDeliveryIds: string[] }

/**
 * 判定投递确认状态。
 *
 * 判据是**每条 pending 自身的年龄**：`nowMs - sentAt >= ackTimeoutMs` 即 missed。
 * 不看 `lastActiveAt`、不看其他消息活动、不看正文——那些都不能证明**这一条**
 * 被写入了会话日志。只有 wake-identity 的精确确认才会移除 pending；旧的泛在场
 * 豁免（`lastActiveAt > pendingWakeAt ⇒ idle`）已在 v0.3.0 显式废止：
 * 它让「会话活着但这条唤醒从未进入 step」在有其他流量时永远不告警。
 * queued（调用方观测）只把「仍在运行中 agent 的 inbox 里排队」的条目从 missed 中排除，
 * 状态仍为 pending；非 queued 的条目照常按年龄判 missed。
 *
 * legacy：`pendingWakes` 为空而 `pendingWakeAt` 非空（升级前遗留，无身份）——
 * 旧形态消息永远不能确认它，本函数按同一超时规则判 missed，让重试带新 ID 替代。
 *
 * @param input - 观测输入
 * @returns 判定结果（纯值，无副作用）
 */
export function decideWakeAck(input: WakeAckInput): WakeAckStatus {
  const structured = input.pendingWakes ?? []
  const queuedSet = new Set((input.queuedDeliveryIds ?? []).filter((id): id is string => typeof id === 'string' && id.length > 0))
  const entries: Array<{ id: string; sentMs: number; queued: boolean }> = []
  for (const p of structured) {
    if (typeof p !== 'object' || p === null) continue
    const sentMs = typeof p.sentAt === 'string' ? Date.parse(p.sentAt) : Number.NaN
    if (Number.isNaN(sentMs)) continue
    const validId = typeof p.deliveryId === 'string' && p.deliveryId.length > 0
    const id = validId ? p.deliveryId : '(missing-delivery-id)'
    // 无有效 deliveryId 的条目（含 legacy 语义）永不被 queued 豁免
    entries.push({ id, sentMs, queued: validId && queuedSet.has(id) })
  }
  let queuedCount = 0
  if (entries.length === 0) {
    if (structured.length > 0) {
      return { kind: 'idle', reason: '待确认投递的时间戳非法（结构化列表无有效条目）' }
    }
    const legacy = input.pendingWakeAt ?? ''
    if (legacy.length === 0) return { kind: 'idle', reason: '无待确认投递' }
    const sentMs = Date.parse(legacy)
    if (Number.isNaN(sentMs)) {
      return { kind: 'idle', reason: '待确认投递的时间戳非法（' + legacy + '）' }
    }
    entries.push({ id: 'legacy', sentMs, queued: false })
  }
  queuedCount = entries.filter((e) => e.queued).length
  const missed = entries.filter((e) => !e.queued && input.nowMs - e.sentMs >= input.ackTimeoutMs)
  if (missed.length > 0) {
    const worst = missed.reduce((a, b) => (input.nowMs - b.sentMs > input.nowMs - a.sentMs ? b : a))
    const waitedMs = input.nowMs - worst.sentMs
    const silentMinutes = Math.round(waitedMs / 60_000)
    return {
      kind: 'missed',
      waitedMs,
      pendingCount: entries.length,
      queuedCount,
      missedDeliveryIds: missed.map((e) => e.id),
      alarm: '⚠ 自我感知圈唤醒未获投递确认：已投递 ' + silentMinutes + ' 分钟仍无精确匹配的回执（非 queued 且超时）'
        + (missed.length > 1 ? '（' + missed.length + ' 条超时）' : '')
        + '——只有身份精确匹配的 user/message 写入会话日志才清除待确认，其他消息活动不算确认。'
        + '投递链路可能未触发执行（队列表项未被驱动 / 会话未激活），需人工介入',
    }
  }
  const waitedMs = Math.max(...entries.map((e) => input.nowMs - e.sentMs))
  return { kind: 'pending', waitedMs, pendingCount: entries.length, queuedCount }
}
