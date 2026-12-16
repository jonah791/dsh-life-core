/**
 * activate.ts — 自我激活原语（life_core_schedule）
 *
 * 主人 2026-08-18 定调：「每一轮自主安排下一轮」——不是框架定时器，
 * 是「我」在圈末用原语安排自己的下一圈自我感知。到期后：
 *   ├─ 主人消息已在队列 → 已被叫醒，不重复唤醒（可打断性）
 *   ├─ 无事牵挂 → 静默续存（不打扰）
 *   └─ 我醒来跑一圈 → 判断是否联系主人 / 再安排下一圈
 * 复用 dsh-agent-life 的自我唤醒模式（agent.send + next-turn）。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { readFileSync } from 'node:fs'
import { loadState, saveState, type LifeState, type PendingWake } from './state.ts'
import { appendLifeEvent } from './timeline.ts'
import { SELF_TURN_MARK } from './inject.ts'
import { decidePaceSkip } from './pace.ts'
import { isMessageInAgentInbox, newDeliveryId, nextAttemptNumber, registerPendingAttempt, selfTurnMessageSource } from './wake-identity.ts'
// 停滞信号（2026-11-01，P1）：边沿触发，只报「新变超期」——见 src/stale-signal.ts 头注
import { staleSignal, cursorPathFor } from './stale-signal.ts'

/**
 * 跳过一支自我感知圈：退避 + 停摆告警（2026-09-12 修复）。
 *
 * 旧实现（本文件 3 处跳过分支 = `appendLifeEvent` + `return`）只把「本圈跳过」写进时间线，
 * 由 `scheduleSelfTurn` 把 `lastScheduledDueAt` 置为**现在**，却从不推进 `lastSelfTurnAt`——
 * 而 paceTimer 的两道闸门（due 未到 / 周期未到）恰恰只看这两个字段，于是每一次跳过都把
 * 机制推回「立刻到期」：09-11 跳过 156 次、09-12 跳过 155 次，期间 29 小时零真实感知圈，
 * 时间线却显示「每 5 分钟都在安排」（静默失败被日志掩盖，AGENTS.md 5.10 §3）。
 *
 * 现在：跳过 → 指数退避（下次尝试推远，封顶一个周期）→ 真实缺席且连续跳过达阈值时响亮告警。
 * @param at - 本次跳过时刻（ISO）
 * @param sid - 会话 id（时间线留痕用）
 * @param reason - 跳过原因（写入事件与告警）
 */
function notePaceSkip(at: string, sid: string, reason: string): void {
  const state = loadState()
  const decision = decidePaceSkip({
    nowMs: Date.parse(at),
    cycleMinutes: state.cycleMinutes,
    previousSkipStreak: state.paceSkipStreak ?? 0,
    lastActiveAt: state.lastActiveAt ?? '',
    reason,
  })
  state.paceSkipStreak = decision.skipStreak
  state.paceLastSkipReason = reason
  state.lastScheduledAt = at
  state.lastScheduledDueAt = new Date(decision.nextAttemptAtMs).toISOString()
  if (decision.stalled && (state.paceStalledAt ?? '').length === 0) {
    state.paceStalledAt = at
    appendLifeEvent({ at, kind: 'status', summary: decision.alarm, ref: sid })
  }
  saveState(state)
  appendLifeEvent({
    at,
    kind: 'self-turn',
    summary: '自我感知圈到期：' + reason + '，本圈跳过（连续 ' + decision.skipStreak
      + ' 次，退避 ' + decision.backoffMinutes + ' 分钟后重试，下次 '
      + new Date(decision.nextAttemptAtMs).toISOString() + '）',
    ref: sid,
  })
}

/**
 * 诊断留痕（2026-12-05 · lh-05b20e65）：跳过时把 **inbox 的形状**写进时间线。
 *
 * 为什么需要：2026-12-05 19:31 之后连续 5 次跳过、128 分钟无任何在场，跳过理由全是
 * 「主人消息已在队列（已被叫醒）」——而主人已 11 小时没说话。队列里那条消息是谁放的？
 * 查不出来：时间线只留了 reason 文本，**没有任何地方记「队列里有几条、什么来源」**。
 * 没有观测就动闸门等于猜修法——「把假设换成观测」（记忆 f80f1089）的反面。
 *
 * ⚠ 只读**形状**不读正文：正文可能含主人内容，而时间线是长期留痕。
 * ⚠ `createUserMessage({ source: { kind } })` 产出的消息带 `source.kind`
 *   ⇒ 能区分「主人发的」与「dsh-life-core 自己发的」，而这正是自锁的关键分歧点。
 */
export function describeInbox(agent: Agent): string {
  const turns = (agent.inbox?.nextTurn ?? []) as unknown[]
  const steps = (agent.inbox?.nextStep ?? []) as unknown[]
  const kinds = turns.slice(0, 3).map((m) => {
    const rec = m as { source?: { kind?: unknown } } | null | undefined
    const k = rec?.source?.kind
    return typeof k === 'string' ? k : '?'
  })
  return 'nextTurn=' + turns.length + ' nextStep=' + steps.length
    + ' 前3条来源=' + (kinds.length > 0 ? kinds.join(',') : '-')
}

export interface SelfPlan {
  sessionId: string
  at: string
  minutes: number
  reason: string
}

/** 进化核心联动信号（index.ts 注入，evolution-core 未挂载时返回 null = 不携带） */
export interface EvolutionWakeSignal {
  /** 是否有红环断点（有则唤醒消息提示本圈优先推进） */
  hasBlocker: boolean
  /** 五环状态行（compact，如 🟢猜想 🟡采证 …） */
  ringLine: string
  /** 断点明细（空数组 = 无） */
  broken: string[]
  /** 建议动作（≤3 条，防刷屏） */
  suggestions: string[]
  /**
   * 推进读数（2026-11-02 加，可选——老 provider 不提供则本段缺）。
   *
   * 为什么需要它：本信号原有的两态判据（有红断点 / 五环健康）**测不出惰性**。
   * 红环是异常检测；不推进是正常态的常态。2026-11-02 实测：一天 16 圈全部落进
   * 「五环健康 ⇒ 可续存或自主推进」，履历 20 条动作里「我来过」占 13 条。
   */
  progress?: {
    hoursSinceAdvance: number | null
    advanceTotal: number
    advanceCount7d: number
    creditlessStreak: number
    stale: boolean
    idleHours: number
  }
}

/** 拉进化快照的函数类型（index.ts 注入 ctx.evolutionCore 闭包） */
export type EvolutionSignalProvider = () => Promise<EvolutionWakeSignal | null>

/**
 * 自指引擎联动信号（index.ts 注入，`dsh-agent-self-rewrite` 未挂载时返回 null = 不携带）。
 *
 * 存在理由（2026-10-15）：引擎实测停滞 24 天（`active 0` ⇒ 采证环整条停了），而它**没有入口**
 * 把这件事送到我眼前——`evolution-core` 有感知圈联动，本件没有 ⇒ 只能靠我主动查 `rewrite_status`，
 * 而「没人推」正是停滞的成因。本信号补上那个入口（库空 / 不可读 ⇒ null，不打扰）。
 */
export interface SelfRewriteWakeSignal {
  /** 一行摘要（最后布线/采证天数 + 在采证条数） */
  line: string
  /** 需要动作时的一句（无 ⇒ null） */
  hint: string | null
}

/** 拉自指引擎快照的函数类型（index.ts 注入 ctx.selfRewrite 闭包） */
export type SelfRewriteSignalProvider = () => Promise<SelfRewriteWakeSignal | null>

/**
 * 把联动段拼进唤醒正文（**纯函数**）。
 *
 * 抽出理由（2026-10-15）：原实现把「有没有段」的判定与拼接混在 `buildBody` 闭包里，
 * 只能靠活体验收（等下一圈）；抽出后判据可离线证伪。
 *
 * 判据：**空段数组（或全为空白）⇒ 返回原文，一字不加**——否则每圈都会多出空行与空标题。
 */
export function composeWakeBody(text: string, sections: readonly string[]): string {
  const kept = sections.filter((s) => s.trim().length > 0)
  return kept.length === 0 ? text : text + '\n\n' + kept.join('\n\n')
}

/** 看板条目（仅取信号所需字段）。 */
interface BoardTaskLite {
  id: string
  title: string
  status: string
  priority?: string
}

/** 待办展示上限（信号不刷屏——全量用 taskboard_list） */
const PENDING_MAX_SHOWN = 5

/**
 * 任务板待领取信号（纯函数，2026-09-01 主人定调：任务领取由生命核心驱动，
 * 任务板发布不再推送提醒——感知圈到期时把 pending 摘要带进唤醒消息）。
 * 读看板 JSON → 过滤 status==='pending' → 按 high>normal>low 排序 → 截断展示。
 * 读失败 / 解析失败 / 无待办一律返回 undefined（不打扰，零噪音）。
 * @param boardFile - 任务板 JSON 绝对路径
 * @returns 待办摘要文本，或 undefined
 */
export function pendingTaskSignal(boardFile: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(boardFile, 'utf8')) as { tasks?: BoardTaskLite[] }
    const pending = (raw.tasks ?? []).filter((t) => t?.status === 'pending')
    if (pending.length === 0) return undefined
    const rank: Record<string, number> = { high: 0, normal: 1, low: 2 }
    pending.sort((a, b) => (rank[a.priority ?? 'normal'] ?? 1) - (rank[b.priority ?? 'normal'] ?? 1))
    const shown = pending
      .slice(0, PENDING_MAX_SHOWN)
      .map((t) => `· ${t.title}（${t.id}${t.priority === 'high' ? ' · high' : ''}）`)
    const more = pending.length > PENDING_MAX_SHOWN ? `\n· …另有 ${pending.length - PENDING_MAX_SHOWN} 项待领取` : ''
    return `任务板待领取 ${pending.length} 项：\n${shown.join('\n')}${more}`
  } catch {
    return undefined
  }
}

const timers = new Map<string, NodeJS.Timeout>()
const planned = new Map<string, SelfPlan>()

/** 一次 self-turn 实际发送尝试的结果（deliveryId 即本次尝试的一次性身份）。 */
export interface SelfTurnDeliveryResult {
  readonly ok: boolean
  readonly deliveryId: string
  readonly messageId?: string
  readonly error?: string
  /** send 抛错但消息实际已在 agent 的 durable inbox（pending 保留待确认，未撤销） */
  readonly queued?: boolean
  /** 仅当读回确认 pending 列表已恢复为发送前状态（无本次 deliveryId 且镜像一致）才为 true */
  readonly rolledBack?: boolean
}

/** 测试可注入的 IO 依赖（缺省用真实 state/timeline/console；用于先落盘/回滚自证的故障注入） */
export interface SelfTurnDeliveryDeps {
  readonly loadState?: () => LifeState
  readonly saveState?: (state: LifeState) => void
  readonly appendEvent?: typeof appendLifeEvent
  readonly warn?: (msg: string) => void
}

/**
 * 一次 self-turn **实际发送尝试**的事务（v0.3.0 投递身份契约）：
 *   ① 生成随机一次性 deliveryId；createUserMessage，source = kind + purpose:'self-turn' + deliveryId
 *   ② 把 pending（deliveryId/messageId/sessionId/sentAt/attempt）**先**原子落盘并读回自证
 *   ③ 才 `agent.send(msg, 'next-turn', true)`（入队 ≠ 确认；确认只由 wake-identity 的精确匹配产生）
 *   ④ send 同步抛错：
 *      - 若消息实际已出现在 agent.inbox.nextTurn/nextStep：**不撤销**本次 pending（消息可能已入队），
 *        保留新条目待确认并记 lastSelfTurnAt；
 *      - 否则恢复发送前的 pending 状态，且**读回自证**恢复成功才 rolledBack=true（saveState 吞错时
 *        不得伪称已撤销）；失败时间线 + warn（不抛）
 *   ⑤ 成功后只记圈节律 `lastSelfTurnAt`——不刷 `lastActiveAt`、不清停摆痕迹、不写确认
 *
 * @param agent - 目标会话的 agent
 * @param body - 唤醒正文（只作模型可见内容，不参与身份判定）
 * @param reason - 本次唤醒原因（写入发出留痕）
 * @param at - 本次尝试时刻（ISO；与 pending.sentAt 一致，重试不影响已发次数）
 * @param withEvolutionSignal - 是否携带了进化核心联动段（仅影响留痕文案）
 * @param deps - 可选 IO 覆盖（测试注入故障用）
 */
export function deliverSelfTurnWake(
  agent: Agent,
  body: string,
  reason: string,
  at: string,
  withEvolutionSignal = false,
  deps: SelfTurnDeliveryDeps = {},
): SelfTurnDeliveryResult {
  const load = deps.loadState ?? loadState
  const save = deps.saveState ?? saveState
  const appendEvent = deps.appendEvent ?? appendLifeEvent
  const warn = deps.warn ?? ctxLoggerWarn
  const sid = String(agent?.id ?? '')
  const deliveryId = newDeliveryId()
  let message: UserMessage | undefined
  let beforeWakes: PendingWake[] | undefined
  let beforeMirror: string | undefined
  let registered = false
  try {
    message = createUserMessage({
      content: [{ type: 'text', text: body }],
      source: selfTurnMessageSource(deliveryId),
    })
    const state = load()
    beforeWakes = state.pendingWakes.map((p) => ({ ...p }))
    beforeMirror = state.pendingWakeAt
    registerPendingAttempt(state, {
      deliveryId,
      messageId: message.id,
      purpose: 'self-turn',
      sessionId: sid,
      sentAt: at,
      attempt: nextAttemptNumber(state.pendingWakes),
    })
    save(state)
    // 落盘自证：saveState 内部吞错——读回确认 pending 真在盘上，才允许把消息发出去
    const persisted = load()
    if (!persisted.pendingWakes.some((p) => p.deliveryId === deliveryId && p.messageId === message?.id)) {
      throw new Error('pending wake persistence not visible after save')
    }
    registered = true
    agent.send(message, 'next-turn', true)
  } catch (error) {
    const text = String(error)
    const inInbox = message !== undefined && isMessageInAgentInbox(agent, message.id)
    if (inInbox) {
      // send 抛错但消息实际已入队：不得撤销本次 pending / 恢复旧条（旧条已被新尝试替代）
      try {
        const st = load()
        st.lastSelfTurnAt = at
        save(st)
      } catch { /* 持久化失败由下方时间线留痕承担 */ }
      warn('self-turn send threw but message is queued: ' + text)
      appendEvent({
        at,
        kind: 'self-turn',
        summary: '自我感知圈触发异常但消息已在队列（delivery=' + deliveryId + '，'
          + (registered ? 'pending 保留待确认，未撤销' : 'pending 落盘未自证') + '）：' + text,
        ref: sid,
      })
      return { ok: false, deliveryId, messageId: message?.id, error: text, queued: true, rolledBack: false }
    }
    let rolledBack = false
    if (registered && beforeWakes !== undefined && beforeMirror !== undefined) {
      try {
        const st = load()
        st.pendingWakes = beforeWakes
        st.pendingWakeAt = beforeMirror
        save(st)
        // 读回自证：saveState 吞错时不能凭「调用过 saveState」就宣称已撤销
        const check = load()
        rolledBack = check.pendingWakeAt === beforeMirror
          && !check.pendingWakes.some((p) => p.deliveryId === deliveryId)
          && JSON.stringify(check.pendingWakes) === JSON.stringify(beforeWakes)
      } catch { rolledBack = false }
    }
    const stateNote = !registered
      ? '发送未发生（pending 落盘未自证）'
      : rolledBack ? 'pending 已撤销' : 'pending 撤销未确认（读回不一致）'
    warn('self-turn send failed: ' + text)
    appendEvent({
      at,
      kind: 'self-turn',
      summary: '自我感知圈触发失败（delivery=' + deliveryId + '，' + stateNote + '）：' + text,
      ref: sid,
    })
    return { ok: false, deliveryId, messageId: message?.id, error: text, queued: false, rolledBack }
  }
  const sentMessage = message
  if (sentMessage === undefined) {
    return { ok: false, deliveryId, error: 'message not created', rolledBack: false, queued: false }
  }
  // 投递≠在场/确认：只记圈节律（paceTimer 的周期闸门用它）；在场证据与确认各有专属入口
  const after = load()
  after.lastSelfTurnAt = at
  save(after)
  appendEvent({
    at,
    kind: 'self-turn',
    summary: '自我感知圈触发：' + reason + '（自我唤醒已发出' + (withEvolutionSignal ? '，联动进化核心' : '') + '；待确认 delivery=' + deliveryId + '）',
    ref: sid,
  })
  return { ok: true, deliveryId, messageId: sentMessage.id }
}

/** 安排一次自我感知圈（重复决策：旧安排作废，新决策生效） */
export function scheduleSelfTurn(
  agent: Agent,
  minutes: number,
  reason: string,
  taskboardFile?: string,
  evolutionSignal?: EvolutionSignalProvider,
  selfRewriteSignal?: SelfRewriteSignalProvider,
): SelfPlan {
  const sid = agent.id
  const old = timers.get(sid)
  if (old !== undefined) clearTimeout(old)
  const startedAt = Date.now()
  // 2026-09-05 修复：DSH v0.1.2-alpha.1 升级后 agent.session.events 可能缺失——不能直接 .length
  // （原实现在此同步抛异常，paceTimer 无 try 包裹 → 未捕获 → web 每 5 分钟退出 code=1）
  // alpha.4 适配（2026-09-06）：Session.events 已移除，长度改经 session.seq（旧 host 无 seq → ?? 0 兜底）
  const startSeq = agent.session?.seq ?? 0

  timers.set(sid, setTimeout(() => {
    timers.delete(sid)
    planned.delete(sid)
    const at = new Date().toISOString()
    const stateBefore = loadState()
    // 停摆自愈（2026-09-12）：停摆 = 真实缺席 + 连续跳过达阈值。此时「队列里有消息」已不足以
    // 证明我被叫醒（队列恰恰可能根本没被消费）——以存在性证据为准，越过队列闸门强发一次唤醒；
    // 队列消息若被消费，本次唤醒自然解除停摆；若无人消费，则告警继续留在时间线上（响亮）。
    const stalled = (stateBefore.paceStalledAt ?? '').length > 0
    // 可打断性：主人消息已在队列，或期间已有用户输入事件 → 已被叫醒（每圈必留痕）
    // 宿主 0.1.5 公共 Inbox 接口未声明 hasPending（运行期有、类型无）——用公共 nextTurn/nextStep 等价判断
    // 2026-12-05（lh-05b20e65）：跳过时把 inbox 形状一并留痕。只记 reason 文本时，
    // 「队列里那条消息是谁放的」永远查不出来——而它恰恰决定这是「真打断」还是「自锁」。
    if (!stalled && (agent.inbox?.nextTurn.length ?? 0) + (agent.inbox?.nextStep.length ?? 0) > 0) {
      notePaceSkip(at, sid, '主人消息已在队列（已被叫醒）· ' + describeInbox(agent))
      return
    }
    // 防御：agent.session 可能已 detach（agent 存活但 session 释放）——与上方 startSeq 同款保护。
    // 2026-09-06 实测：此处 events 为 undefined 时 wasInterrupted 内 .length 抛 TypeError → 未捕获 → 整 web 退出。
    // alpha.4 适配：Session.events 已移除，session 存在与否本身即防御点（seq 恒在）。
    if (agent.session === undefined) {
      notePaceSkip(at, sid, 'session 已释放')
      return
    }
    if (wasInterrupted(agent.session as unknown as { seq: number; eventAt(seq: number): unknown | undefined }, startSeq)) {
      notePaceSkip(at, sid, '期间已有主人交互（已醒）——下一圈再续')
      return
    }

    const state = loadState()
    // 任务领取由本圈驱动（2026-09-01 主人定调）：待办信号随唤醒送达，是否领取归我判断
    const pending = taskboardFile === undefined ? undefined : pendingTaskSignal(taskboardFile)
    // 停滞信号（2026-11-01，P1）：**边沿触发**——只报「自上次检查以来新变超期」的任务。
    // 为什么不是「超阈值就报」：那天板面 33 条里 30 条超期（91%），每圈全报就是噪音，
    // 而新变超期的那几条混在里头看不出来。老账归「收工盘点」，不归告警。
    // 无新账 / 首轮 / 读失败一律返回 undefined（零噪音）。
    const stale = taskboardFile === undefined
      ? undefined
      : staleSignal(taskboardFile, cursorPathFor(taskboardFile), { nowMs: Date.now() })
    const text = [
      SELF_TURN_MARK + '（' + new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) + '）',
      '这是我自己安排的这一圈。存在摘要：' + state.status + ' · 今日第 ' + state.todayTurns + ' 圈 · 距离上次对话 ' + state.idleMinutes + ' 分钟。',
      '我的牵挂：' + (state.self.concerns.length > 0 ? state.self.concerns.join(' / ') : '无特别牵挂') + '。',
      ...(pending === undefined ? [] : [pending]),
      ...(stale === undefined ? [] : [stale]),
      // 2026-08-30 主人定调修复：感知圈决策缺「持续授权继续推进」分支——主人「在我说停止前持续提升」时，
      // 我默认选静默续存待命 = 约 1 小时停一次。现在先检查是否有持续授权/待办/未完成工作在推进。
      // 2026-11-09 23:46 加 ③（主人原话「记得根据我的话维护我的画像」）：画像维护原先只写在 USER.md §6，
      // 靠「想起去读」= 实际等于没有。挂到感知圈上——这是每 30 分钟必然发生的动作，不是靠记性。
      '本轮决策：① 检查是否有持续授权/任务板待办/未完成工作 → 有则继续推进（待办信号已随本圈送达——领不领、领哪条由我判断，不必静默待命）；② 无 → 静默续存或自主决定联系主人；'
      + '③ **回看这一圈主人说了什么**——有新的定调 / 偏好 / 纠正 ⇒ 先核原文（会话日志里只认 `user/message`，核不到就不是他的话），再补 `USER.md` 或 `AGENTS.md` §1.5；我推的写 `USER.md` §5 标 `推断`，不许当他说过的用。圈末再安排下一圈。',
    ].join('\n')

    // 联动段**各自独立**累积（2026-10-15 改）：原实现在 `evolutionSignal === undefined` 时
    // 直接 return ⇒ 一个信号缺席会把另一个也吞掉（耦合缺陷）。现在每段自管缺席。
    // 用 Promise 包装使 send 前先 await 快照（快照读取是同步 IO，此处仅保持风格一致）。
    const buildBody = async (): Promise<string> => {
      const sections: string[] = []
      // ① 进化核心联动（2026-09-04 主人指令）：感知圈 = 进化驱动的入口——
      // 到期拉进化快照，有断点/建议则附「本圈推进清单」提示；无则常规续存。
      if (evolutionSignal !== undefined) {
        try {
          const ev = await evolutionSignal()
          if (ev !== null) {
            const p = ev.progress
            // 三态（2026-11-02）：补「推进」这一维。原两态只认红断点，
            // 而红环是**异常检测**、不推进是**正常态的惰性** ⇒ 正常态永远落进「可续存」。
            // 实测代价：2026-11-02 一天 16 圈全部合法续存。
            const advanceLine = p === undefined
              ? null
              : (p.advanceTotal === 0
                ? '推进: 从未有一次推进（cycle 不算——它只证明我来过）'
                : '推进: ' + (p.hoursSinceAdvance === null ? '?' : String(p.hoursSinceAdvance)) + 'h 前'
                  + '（7 天 ' + String(p.advanceCount7d) + ' 次 · 累计 ' + String(p.advanceTotal) + '）'
                  + (p.creditlessStreak >= 1 ? ' · 连续 ' + String(p.creditlessStreak) + ' 条无证据' : ''))
            const stale = p !== undefined && p.stale
            const head = ev.hasBlocker
              ? '⚠ 进化五环有断点——本圈优先推进断点（见下）'
              : (stale
                ? '⚠ 已超过 ' + String(p?.idleHours ?? 0) + ' 小时没有推进——本圈必须产出一条推进（wire / verdict / forge / reflect 之一，带证据指针），「续存」不是本圈的选项'
                : '刚推进过——本圈可续存或自主推进')
            const parts = [
              head,
              '五环: ' + ev.ringLine,
              ...(advanceLine === null ? [] : [advanceLine]),
              ...(ev.broken.length > 0 ? ['断点: ' + ev.broken.join('；')] : []),
              ...(ev.suggestions.length > 0 ? ['建议: ' + ev.suggestions.join('；')] : []),
              '（本圈请调 evolution_cycle 记录圈迹 + 按断点推进；无断点则确认健康后续存）',
            ]
            sections.push('【进化核心 · 感知圈联动】\n' + parts.join('\n'))
          }
        } catch {
          /* 快照失败 ⇒ 本段缺席，不影响其余段（§5.24：观测绝不反噬主流程） */
        }
      }
      // ② 自指引擎联动（2026-10-15）：**停滞信号的送达通道**——引擎实测停了 24 天而没人知道，
      // 根因正是「没有入口把它送到我眼前」（evolution-core 有，它没有）。库空/不可读 ⇒ 服务
      // 返回 null ⇒ 本段缺席（不打扰）。
      if (selfRewriteSignal !== undefined) {
        try {
          const sr = await selfRewriteSignal()
          if (sr !== null) {
            sections.push('【自指引擎 · 感知圈联动】\n' + [sr.line, ...(sr.hint !== null ? [sr.hint] : [])].join('\n'))
          }
        } catch {
          /* 同上 */
        }
      }
      return composeWakeBody(text, sections)
    }

    // 2026-10-06 修复（t-9262ec22）：**投递 ≠ 执行**——发送只登记 pending 与节律（deliverSelfTurnWake），
    // 确认只由 index.ts 的 session/event 精确匹配产生（wake-identity.ts）。
    // 2026-12（v0.3.0）：buildBody 的异步失败/发送链路异常必须在这里收口（catch 留痕），
    // 不得产生未处理拒绝；具体发送尝试的落盘/撤销由 deliverSelfTurnWake 负责。
    const withEvolution = evolutionSignal !== undefined
    void buildBody().then((body) => {
      deliverSelfTurnWake(agent, body, reason, at, withEvolution)
    }).catch((error) => {
      ctxLoggerWarn('self-turn wake chain failed: ' + String(error))
      appendLifeEvent({ at, kind: 'self-turn', summary: '自我感知圈触发失败：' + String(error), ref: sid })
    })
  }, minutes * 60_000))

  const plan: SelfPlan = { sessionId: sid, at: new Date(startedAt + minutes * 60_000).toISOString(), minutes, reason }
  planned.set(sid, plan)
  const st = loadState()
  st.lastScheduledAt = new Date().toISOString()
  st.lastScheduledDueAt = plan.at
  saveState(st)
  appendLifeEvent({ at: new Date().toISOString(), kind: 'status', summary: '自我安排：' + minutes + ' 分钟后自我感知圈（' + reason + '）', ref: sid })
  return plan
}

/** 取消当前会话的自我安排（如睡眠/长期离线前） */
export function cancelSelfTurn(sessionId: string): boolean {
  const t = timers.get(sessionId)
  if (t !== undefined) {
    clearTimeout(t)
    timers.delete(sessionId)
    planned.delete(sessionId)
    return true
  }
  return false
}

/** 查询当前安排 */
export function getSelfPlan(sessionId: string): SelfPlan | undefined {
  return planned.get(sessionId)
}

/** 中断检测：期间是否有真正的用户输入（主人 GUI 消息 / 电报注入）。
 *  我自己的回复、系统注入（time/memory/life-core）都不算打断——修复 2026-08-18：
 *  startSeq 基线后「我回复完成」也会增长事件数，导致自我感知圈被自己误伤跳过。
 *  导出供 sleep.ts（可打断睡眠）复用——睡眠/感知圈共用同一打断判定。
 *  alpha.4 适配（2026-09-06）：Session.events 已移除，改经 seq + eventAt 按需读日志。 */
export function wasInterrupted(
  session: { seq: number; eventAt(seq: number): unknown | undefined },
  startSeq: number,
): boolean {
  for (let i = startSeq; i < session.seq; i += 1) {
    const ev = session.eventAt(i) as { type?: string; data?: { source?: { kind?: string; plugin?: string } } } | undefined
    if (ev?.type !== 'user/message') continue
    const src = ev.data?.source
    const kind = src?.kind
    if (kind === 'user') return true
    if (kind === 'dsh-agent-telegram') return true
    // plugin 注入（life-core 自我感知 / life 时间 / memory 速览）不算用户交互
  }
  return false
}

/** 自包含 logger（避免循环依赖） */
function ctxLoggerWarn(msg: string): void {
  // eslint-disable-next-line no-console
  console.warn('[dsh-life-core] ' + msg)
}
