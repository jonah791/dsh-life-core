/**
 * wake-identity.test.mjs — 一次性投递身份、精确确认与发送尝试事务的离线测试（v0.3.0）
 *
 * 全部用真实宿主消息形状（createUserMessage → {type:'user/message', data: msg}）与
 * 真实纯迁移函数；仅 deliverSelfTurnWake / loadState 用临时 DSH_HOME（不碰生产状态）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  newDeliveryId,
  selfTurnMessageSource,
  sleepWakeMessageSource,
  existenceInjectMessageSource,
  matchSelfTurnConfirmation,
  confirmSelfTurnDelivery,
  registerPendingAttempt,
  latestPendingSentAt,
  nextAttemptNumber,
  queuedSelfTurnDeliveryIds,
  isMessageInAgentInbox,
} from '../lib/wake-identity.js'
import { deliverSelfTurnWake } from '../lib/activate.js'
import { loadState, saveState } from '../lib/state.js'
import { SELF_TURN_MARK } from '../lib/inject.js'
import { decideWakeAck } from '../lib/wake-ack.js'

const SID = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER = 'session-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const T0 = '2026-12-16T12:00:00.000Z'
const T1 = '2026-12-16T12:10:00.000Z'

function wake(id, deliveryId = 'd-' + id, purpose = 'self-turn') {
  return createUserMessage({
    content: [{ type: 'text', text: `[life-core] 自我感知 测试 ${id}` }],
    source: { kind: 'dsh-life-core', purpose, deliveryId },
  })
}
function eventOf(message) {
  return { type: 'user/message', data: message }
}
function pendingOf(message, deliveryId, over = {}) {
  return { deliveryId, messageId: message.id, purpose: 'self-turn', sessionId: SID, sentAt: T0, attempt: 1, ...over }
}
function baseState(over = {}) {
  return {
    pendingWakes: [],
    pendingWakeAt: '',
    idleMinutes: 9,
    lastActiveAt: '',
    paceSkipStreak: 2,
    paceStalledAt: '2026-12-16T01:00:00.000Z',
    paceLastSkipReason: '主人消息已在队列',
    ...over,
  }
}
function withHome(fn) {
  const root = mkdtempSync(join(tmpdir(), 'lifecore-wake-identity-'))
  const old = process.env.DSH_HOME
  process.env.DSH_HOME = root
  mkdirSync(join(root, 'life-core'), { recursive: true })
  try {
    return fn(root)
  } finally {
    if (old === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = old
    rmSync(root, { recursive: true, force: true })
  }
}
const readLog = (root) => {
  try {
    return readFileSync(join(root, 'life-core', 'life-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}

// ── 统一 source 类型与三个生产者 ─────────────────────────────────────────────

test('source 单一类型：self-turn 带随机一次性 deliveryId + purpose；sleep/existence 带 purpose、无 deliveryId', () => {
  const a = newDeliveryId()
  const b = newDeliveryId()
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(a, b, '每次生成必须是新的一次性 ID')
  assert.deepEqual(selfTurnMessageSource(a), { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: a })
  assert.deepEqual(sleepWakeMessageSource(), { kind: 'dsh-life-core', purpose: 'sleep-wake' })
  assert.deepEqual(existenceInjectMessageSource(), { kind: 'dsh-life-core', purpose: 'existence-inject' })
  assert.equal('deliveryId' in sleepWakeMessageSource(), false)
  assert.equal('deliveryId' in existenceInjectMessageSource(), false)
  // 三个生产者 source 的 kind 相同、purpose 两两不同
  const purposes = new Set([selfTurnMessageSource(a).purpose, sleepWakeMessageSource().purpose, existenceInjectMessageSource().purpose])
  assert.equal(purposes.size, 3)
})

test('真实消息形状：createUserMessage 产出的 user/message 可被精确匹配（宿主 id 保留）', () => {
  const m = createUserMessage({ content: [{ type: 'text', text: 'x' }], source: selfTurnMessageSource('d-1') })
  assert.equal(m.role, 'user')
  assert.ok(m.id.length > 0)
  const p = pendingOf(m, 'd-1')
  assert.equal(matchSelfTurnConfirmation(eventOf(m), SID, [p]), p)
})

// ── 同 kind 其他生产者永不确认 ──────────────────────────────────────────────

test('existence-inject / sleep-wake / 旧无 purpose 形态：即使正文带自我感知标记也永不确认 self-turn pending', () => {
  const target = wake('target', 'd-target')
  const p = pendingOf(target, 'd-target')
  const state = baseState({ pendingWakes: [p], pendingWakeAt: T0 })
  const lookalikes = [
    createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK + '（12:00）伪造正文' }], source: existenceInjectMessageSource() }),
    createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK + ' 睡眠同名正文' }], source: sleepWakeMessageSource() }),
    createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK }], source: { kind: 'dsh-life-core' } }), // 旧形态
    createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK }], source: { kind: 'dsh-life-core', purpose: 'self-turn' } }), // 缺 deliveryId
  ]
  for (const m of lookalikes) {
    assert.equal(matchSelfTurnConfirmation(eventOf(m), SID, [p]), null, '非目标形状命中了: ' + JSON.stringify(m.source))
    assert.equal(confirmSelfTurnDelivery(state, eventOf(m), SID, T1), null)
  }
  assert.deepEqual(state.pendingWakes, [p])
  assert.equal(state.pendingWakeAt, T0)
  assert.equal(state.paceSkipStreak, 2, '未确认不得归零停摆计数')
  assert.equal(state.paceStalledAt, '2026-12-16T01:00:00.000Z')
  assert.equal(state.idleMinutes, 9)
  assert.equal(state.lastActiveAt, '')
})

// ── 精确 A 清 A 留 B；同会话多尝试替代 ─────────────────────────────────────

test('精确 A 清 A 留 B：只移除命中的条目、只做一次健康副作用，兼容镜像指向剩余最新 sentAt', () => {
  const ma = wake('A', 'd-A')
  const mb = wake('B', 'd-B')
  const pa = pendingOf(ma, 'd-A')
  const pb = pendingOf(mb, 'd-B', { sessionId: OTHER, sentAt: T1, attempt: 1 })
  const state = baseState({ pendingWakes: [pa, pb], pendingWakeAt: T1 })
  const matched = confirmSelfTurnDelivery(state, eventOf(ma), SID, T1)
  assert.equal(matched, pa)
  assert.deepEqual(state.pendingWakes, [pb])
  assert.equal(state.pendingWakeAt, T1)
  assert.equal(state.idleMinutes, 0)
  assert.equal(state.lastActiveAt, T1)
  assert.equal(state.paceSkipStreak, 0)
  assert.equal(state.paceStalledAt, '')
  assert.equal(state.paceLastSkipReason, '')
})

test('多尝试替代规则（全局单 active）：新尝试替代异会话旧条目（attempt 全局递增），旧 ID/旧会话事件不清新 pending', () => {
  const ma = wake('A', 'd-A')
  const mb = wake('B', 'd-B')
  const mc = wake('C', 'd-C')
  const state = baseState()
  const pa = pendingOf(ma, 'd-A')
  registerPendingAttempt(state, pa)
  assert.equal(state.pendingWakeAt, T0)
  const pb = pendingOf(mb, 'd-B', { sessionId: OTHER, sentAt: T1, attempt: nextAttemptNumber(state.pendingWakes) })
  assert.equal(pb.attempt, 2)
  registerPendingAttempt(state, pb)
  assert.deepEqual(state.pendingWakes, [pb], '异会话旧条目也必须被新尝试替代（全局至多一条 active）')
  assert.equal(state.pendingWakeAt, T1)
  // 旧会话 A 的精确事件不得确认当前 B（A 已非 active）
  assert.equal(confirmSelfTurnDelivery(state, eventOf(ma), SID, T1), null)
  assert.deepEqual(state.pendingWakes, [pb])
  // 再发 C（回到 SID）：再替代 B；旧 B 在 OTHER 的精确事件也不清新 C
  const pc = pendingOf(mc, 'd-C', { sessionId: SID, sentAt: '2026-12-16T12:20:00.000Z', attempt: nextAttemptNumber(state.pendingWakes) })
  assert.equal(pc.attempt, 3)
  registerPendingAttempt(state, pc)
  assert.deepEqual(state.pendingWakes, [pc])
  assert.equal(state.pendingWakeAt, pc.sentAt)
  assert.equal(latestPendingSentAt([]), '')
  assert.equal(confirmSelfTurnDelivery(state, eventOf(mb), OTHER, T1), null)
  assert.deepEqual(state.pendingWakes, [pc])
  // 当前 C 的精确事件清 C
  assert.equal(confirmSelfTurnDelivery(state, eventOf(mc), SID, T1)?.deliveryId, 'd-C')
  assert.deepEqual(state.pendingWakes, [])
  assert.equal(state.pendingWakeAt, '')
})

test('纯确认对人工脏列表只移除精确匹配那一条（p !== matched；同 deliveryId 的另一条不被连带删）', () => {
  const ma = wake('A', 'd-A')
  const pMatch = pendingOf(ma, 'd-A')
  const pForeign = { ...pendingOf(ma, 'd-A'), sessionId: OTHER, messageId: 'foreign-message-id', sentAt: T1 }
  const state = baseState({ pendingWakes: [pMatch, pForeign], pendingWakeAt: T1 })
  assert.equal(confirmSelfTurnDelivery(state, eventOf(ma), SID, T1), pMatch)
  assert.deepEqual(state.pendingWakes, [pForeign], '只能移除 matched 那一条；同 deliveryId 其他条目保留')
  assert.equal(state.pendingWakeAt, T1)
})

// ── queued 观测 helper：仅 running + 同会话 + messageId 仍在 durable inbox 才算 queued ──

test('queued helper（真实 Agent.status/inbox 形状）：running 且 messageId 在 nextTurn/nextStep 的同会话 pending 才算 queued', () => {
  const m1 = wake('Q1', 'd-q1')
  const m2 = wake('Q2', 'd-q2')
  const m3 = wake('Q3', 'd-q3')
  const m4 = wake('Q4', 'd-q4')
  const p1 = pendingOf(m1, 'd-q1', { sessionId: SID })
  const p2 = pendingOf(m2, 'd-q2', { sessionId: SID })
  const p3 = pendingOf(m3, 'd-q3', { sessionId: OTHER })
  const p4 = pendingOf(m4, 'd-q4', { sessionId: SID })
  const running = { id: SID, status: 'running', inbox: { nextTurn: [m1], nextStep: [] } }
  assert.deepEqual(queuedSelfTurnDeliveryIds([p1, p2, p3, p4], [running]), ['d-q1'], '只有 m1 在 running agent 的 nextTurn 且同会话')
  // nextStep 队列同样算
  const stepAgent = { id: SID, status: 'running', inbox: { nextTurn: [], nextStep: [m2] } }
  assert.deepEqual(queuedSelfTurnDeliveryIds([p2, p1], [stepAgent]), ['d-q2'])
  // 错会话的 pending 不算（即使同 messageId 在别人的队列里也不可能，这里用错 session 的 p3）
  const foreignInbox = { id: SID, status: 'running', inbox: { nextTurn: [], nextStep: [m3] } }
  assert.deepEqual(queuedSelfTurnDeliveryIds([p3], [foreignInbox]), [])
  // idle（队列卡死）/ agent 消失 / 消息不在队列 → 不 queued
  assert.deepEqual(queuedSelfTurnDeliveryIds([p1], [{ ...running, status: 'idle' }]), [])
  assert.deepEqual(queuedSelfTurnDeliveryIds([p1], []), [])
  assert.deepEqual(queuedSelfTurnDeliveryIds([p2], [running]), [])
  assert.deepEqual(queuedSelfTurnDeliveryIds([p1], [{ id: OTHER, status: 'running', inbox: { nextTurn: [m1], nextStep: [] } }]), [])
  // agent.id 缺失时按 session.id 识别
  assert.deepEqual(queuedSelfTurnDeliveryIds([p1], [{ session: { id: SID }, status: 'running', inbox: { nextTurn: [m1], nextStep: [] } }]), ['d-q1'])
  // 无有效 deliveryId 的脏条目永不 queued
  assert.deepEqual(queuedSelfTurnDeliveryIds([{ ...p1, deliveryId: '' }], [running]), [])
  // inbox 判定按宿主 message.id
  assert.equal(isMessageInAgentInbox(running, m1.id), true)
  assert.equal(isMessageInAgentInbox(running, m2.id), false)
  assert.equal(isMessageInAgentInbox(null, m1.id), false)
  assert.equal(isMessageInAgentInbox({ id: SID, status: 'running', inbox: { nextTurn: 'bad', nextStep: [] } }, m1.id), false)
})

test('重复同一 ID 幂等：二次事件不再确认、不动此后建立的新 pending、不再执行健康副作用', () => {
  const ma = wake('A', 'd-A')
  const mc = wake('C', 'd-C')
  const state = baseState({ pendingWakes: [pendingOf(ma, 'd-A')], pendingWakeAt: T0 })
  assert.equal(confirmSelfTurnDelivery(state, eventOf(ma), SID, T1)?.deliveryId, 'd-A')
  // 第一次后模拟新的健康痕迹 + 新 pending C（被别的会话/后续尝试建立）
  state.paceSkipStreak = 3
  state.paceStalledAt = '2026-12-16T02:00:00.000Z'
  state.idleMinutes = 7
  const pc = pendingOf(mc, 'd-C', { sessionId: OTHER, sentAt: T1 })
  registerPendingAttempt(state, pc)
  const snapshot = JSON.parse(JSON.stringify(state))
  assert.equal(confirmSelfTurnDelivery(state, eventOf(ma), SID, '2026-12-16T13:00:00.000Z'), null, '重复旧事件不得再确认')
  assert.deepEqual(state, snapshot, '重复事件改动了状态（新 pending/健康痕迹被误动）')
})

// ── 正文相同但 ID 不同；错字段一律不确认 ─────────────────────────────────────

test('正文逐字相同：只有 deliveryId+宿主 id 匹配当前 pending 的那条能确认；旧 ID 不清当前', () => {
  const sameText = SELF_TURN_MARK + '（12:00）\n这是我自己安排的这一圈。'
  const ma = createUserMessage({ content: [{ type: 'text', text: sameText }], source: { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-old' } })
  const mb = createUserMessage({ content: [{ type: 'text', text: sameText }], source: { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-current' } })
  assert.notEqual(ma.id, mb.id)
  const pb = pendingOf(mb, 'd-current')
  const state = baseState({ pendingWakes: [pb], pendingWakeAt: T0 })
  assert.equal(confirmSelfTurnDelivery(state, eventOf(ma), SID, T1), null, '正文相同不能成为确认依据')
  assert.deepEqual(state.pendingWakes, [pb])
  assert.equal(confirmSelfTurnDelivery(state, eventOf(mb), SID, T1), pb)
  assert.deepEqual(state.pendingWakes, [])
})

test('缺字段/错 session/错 messageId/错 kind/坏形状：match 返回 null 且 confirm 不改任何字段', () => {
  const target = wake('T', 'd-target')
  const pb = pendingOf(target, 'd-target')
  const wrongMsgId = createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK }], source: { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-target' } })
  assert.notEqual(wrongMsgId.id, target.id)
  const shapes = [
    [eventOf(wrongMsgId), SID],
    [eventOf(target), OTHER],
    [{ type: 'assistant/message', data: target }, SID],
    [{ type: 'user/message', data: { ...target, source: { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-x' } } }, SID],
    [{ type: 'user/message', data: { ...target, source: { kind: 'user', purpose: 'self-turn', deliveryId: 'd-target' } } }, SID],
    [{ type: 'user/message', data: { ...target, source: null } }, SID],
    [{ type: 'user/message', data: null }, SID],
    [null, SID],
    [eventOf(target), ''],
  ]
  for (const [ev, sid] of shapes) {
    const state = baseState({ pendingWakes: [pb], pendingWakeAt: T0 })
    const before = JSON.stringify(state)
    assert.equal(matchSelfTurnConfirmation(ev, sid, [pb]), null, '坏形状不应命中: ' + JSON.stringify(ev))
    assert.equal(confirmSelfTurnDelivery(state, ev, sid, T1), null)
    assert.equal(JSON.stringify(state), before, '未匹配时不得改任何字段')
  }
})

test('歧义安全：同一 deliveryId 出现两条 active（损坏状态）→ 拒绝确认（宁可超时也不误清）', () => {
  const m = wake('A', 'd-A')
  const p1 = pendingOf(m, 'd-A')
  const p2 = { ...p1, attempt: 2 } // 同会话同 deliveryId 同 messageId 的重复记录（正常代码不会产生，仅防脏状态）
  assert.equal(matchSelfTurnConfirmation(eventOf(m), SID, [p1, p2]), null)
})

// ── legacy pending 只超时 → missed，由新 ID 重试替代；不被旧消息确认 ─────────

test('legacy：只有 pendingWakeAt → 旧形态消息不确认；超时判 missed(legacy)；新 ID 尝试替代后才恢复正常计时', () => {
  const legacyMsg = createUserMessage({ content: [{ type: 'text', text: SELF_TURN_MARK + ' 旧消息' }], source: { kind: 'dsh-life-core' } })
  const state = baseState({ pendingWakeAt: T0, pendingWakes: [] })
  assert.equal(confirmSelfTurnDelivery(state, eventOf(legacyMsg), SID, T1), null)
  assert.equal(state.pendingWakeAt, T0)
  const now = Date.parse(T0) + 11 * 60_000
  const ackLegacy = decideWakeAck({ nowMs: now, pendingWakes: state.pendingWakes, pendingWakeAt: state.pendingWakeAt, ackTimeoutMs: 10 * 60_000 })
  assert.equal(ackLegacy.kind, 'missed')
  assert.deepEqual(ackLegacy.missedDeliveryIds, ['legacy'])
  // 重试：新 ID 尝试发出前登记 → legacy 被替代，计时按新 sentAt
  const retryMsg = wake('retry', 'd-new')
  registerPendingAttempt(state, pendingOf(retryMsg, 'd-new', { sentAt: new Date(now).toISOString(), attempt: 1 }))
  assert.equal(state.pendingWakes.length, 1)
  assert.equal(state.pendingWakeAt, new Date(now).toISOString())
  const ackNew = decideWakeAck({ nowMs: now + 60_000, pendingWakes: state.pendingWakes, pendingWakeAt: state.pendingWakeAt, ackTimeoutMs: 10 * 60_000 })
  assert.equal(ackNew.kind, 'pending', '新尝试应重新计时，不能被 legacy 的旧时刻拖成立即 missed')
  // 旧形态旧消息仍不能确认新 pending
  assert.equal(confirmSelfTurnDelivery(state, eventOf(legacyMsg), SID, T1), null)
  assert.equal(state.pendingWakes.length, 1)
})

// ── 重启：loadState 保留 pendingWakes / legacy 可加载 ───────────────────────

test('重启恢复：saveState→loadState 保留 pendingWakes 全字段与镜像；旧 state 无 pendingWakes 可加载为 [] 且保留 legacy pendingWakeAt', () => withHome((root) => {
  const m = wake('persist', 'd-persist')
  const entry = pendingOf(m, 'd-persist')
  const st = loadState()
  st.pendingWakes = [entry]
  st.pendingWakeAt = T0
  st.lastActiveAt = '2026-12-15T00:00:00.000Z'
  saveState(st)
  const reloaded = loadState()
  assert.deepEqual(reloaded.pendingWakes, [entry])
  assert.equal(reloaded.pendingWakeAt, T0)
  // 模拟旧版 state.json（没有 pendingWakes 字段，只有 pendingWakeAt）
  const path = join(root, 'life-core', 'state.json')
  const raw = JSON.parse(readFileSync(path, 'utf8'))
  delete raw.pendingWakes
  writeFileSync(path, JSON.stringify(raw), 'utf8')
  const oldLoaded = loadState()
  assert.deepEqual(oldLoaded.pendingWakes, [])
  assert.equal(oldLoaded.pendingWakeAt, T0, 'legacy pending 必须原样可加载（不被静默当作已确认）')
  // 损坏的 pendingWakes（非数组）→ 归一化为 []
  raw.pendingWakes = { bad: true }
  writeFileSync(path, JSON.stringify(raw), 'utf8')
  assert.deepEqual(loadState().pendingWakes, [])
}))

// ── 发送尝试事务：先落盘 → send；同步抛错撤销并留痕；不把发出当确认 ───────────

test('deliverSelfTurnWake：send 时 pending 已落盘（含 deliveryId/messageId/sessionId/sentAt/attempt），发出不等于确认', () => withHome((root) => {
  const st0 = loadState()
  st0.lastActiveAt = '2026-12-15T00:00:00.000Z'
  st0.paceSkipStreak = 2
  st0.paceStalledAt = '2026-12-16T01:00:00.000Z'
  st0.paceLastSkipReason = '原因'
  saveState(st0)
  const calls = []
  const fakeAgent = {
    id: SID,
    send(message, target, wakeup) {
      const onDisk = loadState()
      calls.push({ message, target, wakeup, onDisk })
    },
  }
  const r1 = deliverSelfTurnWake(fakeAgent, '[life-core] 自我感知（12:00）正文', '测试原因', T0, true)
  assert.equal(r1.ok, true)
  assert.match(r1.deliveryId, /^[0-9a-f-]{36}$/)
  assert.equal(calls.length, 1)
  const c = calls[0]
  assert.equal(c.target, 'next-turn')
  assert.equal(c.wakeup, true)
  assert.equal(c.message.role, 'user')
  assert.deepEqual(c.message.source, { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: r1.deliveryId })
  assert.equal(c.message.id, r1.messageId)
  assert.equal(c.onDisk.pendingWakes.length, 1, 'send 被调用时 pending 必须已在盘上')
  assert.deepEqual(c.onDisk.pendingWakes[0], {
    deliveryId: r1.deliveryId, messageId: c.message.id, purpose: 'self-turn', sessionId: SID, sentAt: T0, attempt: 1,
  })
  assert.equal(c.onDisk.pendingWakeAt, T0)
  const after = loadState()
  assert.equal(after.lastSelfTurnAt, T0, '成功后只记圈节律')
  assert.equal(after.pendingWakes.length, 1, '发出≠确认：pending 必须保留待确认')
  assert.equal(after.lastActiveAt, '2026-12-15T00:00:00.000Z', '发出不得刷 lastActiveAt')
  assert.equal(after.paceSkipStreak, 2, '发出不得归零停摆痕迹')
  assert.equal(after.paceStalledAt, '2026-12-16T01:00:00.000Z')
  const logs = readLog(root)
  assert.ok(logs.some((e) => e.kind === 'self-turn' && /待确认 delivery=/.test(e.summary) && e.summary.includes(r1.deliveryId)))
  assert.equal(logs.filter((e) => /写入会话日志/.test(e.summary)).length, 0, '发出不是确认，不得写确认时间线')
  // 第二次尝试：新随机 ID、同会话旧条目被替代、attempt=2
  const r2 = deliverSelfTurnWake(fakeAgent, '正文2', '重试', T1)
  assert.equal(r2.ok, true)
  assert.notEqual(r2.deliveryId, r1.deliveryId)
  const onDisk2 = calls[1].onDisk
  assert.equal(onDisk2.pendingWakes.length, 1)
  assert.equal(onDisk2.pendingWakes[0].deliveryId, r2.deliveryId)
  assert.equal(onDisk2.pendingWakes[0].attempt, 2)
  assert.equal(onDisk2.pendingWakeAt, T1)
}))

test('deliverSelfTurnWake：send 同步抛错 → 撤销该条（恢复发送前状态）、留失败时间线、不抛、无未处理拒绝', () => withHome((root) => {
  // 先有旧 pending A（模拟另一会话/旧尝试仍在待确认）
  const mOld = wake('old', 'd-old')
  const st0 = loadState()
  st0.pendingWakes = [pendingOf(mOld, 'd-old', { sessionId: OTHER, sentAt: T0 })]
  st0.pendingWakeAt = T0
  st0.lastSelfTurnAt = '2026-12-16T11:00:00.000Z'
  st0.paceSkipStreak = 2
  saveState(st0)
  let seen = null
  const fakeAgent = {
    id: SID,
    send(message) {
      seen = loadState()
      throw new Error('boom-send')
    },
  }
  let result
  assert.doesNotThrow(() => { result = deliverSelfTurnWake(fakeAgent, '正文', '测试', T1) })
  assert.equal(result.ok, false)
  assert.equal(result.rolledBack, true, '读回确认恢复成功后才 rolledBack=true')
  assert.equal(result.queued, false)
  assert.match(result.error, /boom-send/)
  assert.ok(seen !== null)
  assert.equal(seen.pendingWakes.length, 1, 'send 调用时全局只有新 pending（已落盘；异会话旧条已被替代）')
  assert.equal(seen.pendingWakes[0].deliveryId, result.deliveryId)
  assert.equal(seen.pendingWakes[0].sessionId, SID)
  const after = loadState()
  assert.deepEqual(after.pendingWakes, st0.pendingWakes, '未入队且抛错后必须撤销本次尝试，恢复发送前 pending')
  assert.equal(after.pendingWakeAt, T0)
  assert.equal(after.lastSelfTurnAt, '2026-12-16T11:00:00.000Z', '发送失败不得更新节律')
  assert.equal(after.paceSkipStreak, 2, '发送失败不得改健康痕迹')
  const logs = readLog(root)
  const fail = logs.filter((e) => e.kind === 'self-turn' && /触发失败/.test(e.summary))
  assert.equal(fail.length, 1)
  assert.match(fail[0].summary, /pending 已撤销/)
  assert.match(fail[0].summary, /boom-send/)
  assert.ok(fail[0].summary.includes(result.deliveryId))
  assert.equal(logs.filter((e) => /待确认 delivery=/.test(e.summary)).length, 0, '失败不得写「已发出待确认」')
}))

test('deliverSelfTurnWake：无旧 pending 时 send 抛错 → pendingWakes=[]、pendingWakeAt=""（不留幽灵待确认）', () => withHome(() => {
  const fakeAgent = { id: SID, send() { throw new Error('sync-send-fail') } }
  const r = deliverSelfTurnWake(fakeAgent, '正文', '测试', T0)
  assert.equal(r.ok, false)
  assert.equal(r.rolledBack, true)
  const after = loadState()
  assert.deepEqual(after.pendingWakes, [])
  assert.equal(after.pendingWakeAt, '')
  assert.equal(after.lastSelfTurnAt, '')
}))

test('deliverSelfTurnWake：send 抛错但消息实际已在 agent.inbox → 不撤销/不恢复旧 pending，保留新条待确认并记节律', () => withHome((root) => {
  const mOld = wake('old', 'd-old')
  const st0 = loadState()
  st0.pendingWakes = [pendingOf(mOld, 'd-old', { sessionId: OTHER, sentAt: T0 })]
  st0.pendingWakeAt = T0
  st0.lastSelfTurnAt = '2026-12-16T11:00:00.000Z'
  saveState(st0)
  const inbox = { nextTurn: [], nextStep: [] }
  const fakeAgent = {
    id: SID,
    status: 'running',
    inbox,
    send(message) {
      inbox.nextTurn.push(message) // 模拟宿主已 durable splice 入队后才抛错
      throw new Error('throw-after-inbox-splice')
    },
  }
  let result
  assert.doesNotThrow(() => { result = deliverSelfTurnWake(fakeAgent, '正文', '测试', T1) })
  assert.equal(result.ok, false)
  assert.equal(result.queued, true, '消息仍在 inbox → queued=true')
  assert.equal(result.rolledBack, false, '已在队列的消息不得撤销 pending')
  assert.match(result.error, /throw-after-inbox-splice/)
  const after = loadState()
  assert.equal(after.pendingWakes.length, 1)
  assert.equal(after.pendingWakes[0].deliveryId, result.deliveryId, '必须保留本次新 pending')
  assert.equal(after.pendingWakes[0].messageId, result.messageId)
  assert.equal(after.pendingWakes[0].sessionId, SID)
  assert.equal(after.pendingWakeAt, T1)
  assert.equal(after.lastSelfTurnAt, T1, '消息已入队/已触发 → 记圈节律')
  assert.equal(isMessageInAgentInbox(fakeAgent, result.messageId), true)
  // 该 pending 现在被 queued helper 识别（running + 消息在 nextTurn）
  assert.deepEqual(queuedSelfTurnDeliveryIds(after.pendingWakes, [fakeAgent]), [result.deliveryId])
  const logs = readLog(root)
  const fail = logs.filter((e) => e.kind === 'self-turn' && /触发异常但消息已在队列/.test(e.summary))
  assert.equal(fail.length, 1)
  assert.match(fail[0].summary, /pending 保留待确认，未撤销/)
  assert.doesNotMatch(fail[0].summary, /pending 已撤销/)
  assert.ok(fail[0].summary.includes(result.deliveryId))
}))

test('deliverSelfTurnWake：回滚 save 吞错 → 读回自证失败，rolledBack=false 且不伪称已撤销', () => withHome(() => {
  const fakeAgent = { id: SID, send() { throw new Error('boom-noqueue') } }
  let saves = 0
  const logs = []
  const flakySave = (st) => {
    saves += 1
    if (saves === 1) saveState(st) // 首次落盘成功；第二次（回滚）静默失败，模拟 saveState 吞错
  }
  const r = deliverSelfTurnWake(fakeAgent, '正文', '测试', T0, false, {
    saveState: flakySave,
    appendEvent: (ev) => { logs.push(ev) },
    warn: () => {},
  })
  assert.equal(r.ok, false)
  assert.equal(r.rolledBack, false, '读回仍见本次 deliveryId → 不得声称已撤销')
  assert.equal(r.queued, false)
  assert.equal(saves, 2)
  const after = loadState()
  assert.equal(after.pendingWakes.length, 1)
  assert.equal(after.pendingWakes[0].deliveryId, r.deliveryId, '回滚未落盘：新 pending 仍在，将按超时 missed→新 ID 重试')
  const fail = logs.filter((e) => e.kind === 'self-turn' && /触发失败/.test(e.summary))
  assert.equal(fail.length, 1)
  assert.match(fail[0].summary, /pending 撤销未确认（读回不一致）/)
  assert.doesNotMatch(fail[0].summary, /pending 已撤销/)
  assert.match(fail[0].summary, /boom-noqueue/)
}))

test('deliverSelfTurnWake：首次 pending 落盘读回不可见 → 不调用 send、不伪称已撤销', () => withHome(() => {
  let sendCalls = 0
  const fakeAgent = { id: SID, send() { sendCalls += 1 } }
  const logs = []
  const r = deliverSelfTurnWake(fakeAgent, '正文', '测试', T0, false, {
    saveState: () => {}, // 首次保存即静默失败
    appendEvent: (ev) => { logs.push(ev) },
    warn: () => {},
  })
  assert.equal(sendCalls, 0, 'pending 未落盘自证前不得发送')
  assert.equal(r.ok, false)
  assert.equal(r.rolledBack, false)
  assert.match(r.error, /persistence not visible/)
  const fail = logs.filter((e) => e.kind === 'self-turn' && /触发失败/.test(e.summary))
  assert.equal(fail.length, 1)
  assert.match(fail[0].summary, /发送未发生（pending 落盘未自证）/)
  assert.doesNotMatch(fail[0].summary, /pending 已撤销/)
}))

test('源码级：scheduleSelfTurn 的异步发送链带 .catch（buildBody/发送链失败不得产生未处理拒绝）', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'activate.ts')
  const code = readFileSync(src, 'utf8')
  const start = code.indexOf('void buildBody().then(')
  assert.ok(start > 0, '找不到 buildBody 的异步发送链——契约测试前提失效')
  const tail = code.slice(start, code.indexOf('}, minutes * 60_000)', start))
  assert.match(tail, /\.catch\(\(error\) => \{/, '异步发送链必须显式 catch 并留痕')
})
