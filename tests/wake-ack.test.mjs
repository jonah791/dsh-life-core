/**
 * wake-ack.test.mjs — 「唤醒投递后是否写入会话日志并进入本轮」判定的离线单测
 *
 * 覆盖 2026-10-06 事故（t-9262ec22：06:29 感知圈唤醒发出后 3h04m 零重试零告警）的修复：
 *   ① **尸体测试**：现场样本（投递后 184 分钟无任何回执）必须告警——不接受「恒不告警」；
 *   ② **2026-12（v0.3.0）有意更改的语义**：「投递之后有任意在场证据（lastActiveAt 更新 /
 *      其他消息活动）⇒ idle 不告警」已废止——它让「会话活着、其他流量不断，但这一条唤醒
 *      从未进入 step」的失败永不告警（假阴性）。现在 missed 只看每条 pending 自身是否
 *      超时且未被精确确认；lastActiveAt 不再是 decideWakeAck 的输入。旧测试「防误报：
 *      超时但期间有在场证据 → idle」相应改为红测「仍须 missed」，旧语义作为历史写在文件头；
 *   ③ 防误报：未超时 → pending（继续等，不是确认）；
 *   ④ **源码级契约**（行为测试见 wake-wiring.test.mjs）：deliverSelfTurnWake 的发送分支
 *      不得再把「发出」当在场/执行证据，且 pending 落盘必须早于 agent.send。
 * 运行：node --test tests/wake-ack.test.mjs（在插件根目录；需先 npm run build）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { decideWakeAck, WAKE_ACK_TIMEOUT_MS } from '../lib/wake-ack.js'

/** 2026-10-06 事故现场时刻：本地 06:29 投递（UTC 22:29 前一日） */
const SENT = Date.parse('2026-10-05T22:29:03.570Z')
const NOW = Date.parse('2026-10-06T01:33:17.594Z') // UTC 01:33 = 本地 09:33（3h04m 后）
const SENT_ISO = new Date(SENT).toISOString()

/** 结构化判定输入（缺省 = 现场：3 小时前投递的一条 self-turn pending） */
function input(over = {}) {
  return {
    nowMs: NOW,
    pendingWakes: [{ deliveryId: 'd-corpse', purpose: 'self-turn', sentAt: SENT_ISO }],
    ackTimeoutMs: WAKE_ACK_TIMEOUT_MS,
    ...over,
  }
}
function legacyInput(over = {}) {
  return {
    nowMs: NOW,
    pendingWakeAt: SENT_ISO,
    ackTimeoutMs: WAKE_ACK_TIMEOUT_MS,
    ...over,
  }
}

test('尸体测试：2026-10-06 现场样本（结构化 pending，投递 184 分钟无回执）必须告警', () => {
  const d = decideWakeAck(input())
  assert.equal(d.kind, 'missed')
  assert.match(d.alarm, /未获投递确认/)
  assert.match(d.alarm, /18\d 分钟/)
  assert.deepEqual(d.missedDeliveryIds, ['d-corpse'])
  assert.equal(d.pendingCount, 1)
})

test('尸体测试：legacy 单槽（只有 pendingWakeAt、无身份）按同一超时规则必判 missed', () => {
  const d = decideWakeAck(legacyInput())
  assert.equal(d.kind, 'missed')
  assert.deepEqual(d.missedDeliveryIds, ['legacy'])
  assert.match(d.alarm, /未获投递确认/)
})

test('有意更改的旧语义：期间有在场证据（lastActiveAt 刷新/其他消息活动）不再豁免 missed', () => {
  // 旧实现：lastActiveAt > sent ⇒ idle「排队属正常」。v0.3.0 起：泛在场不是**这一条**
  // 投递的确认；其它消息不断只会让失败藏得更深。lastActiveAt 即使传入也被忽略。
  for (const over of [
    { lastActiveAt: new Date(NOW - 60_000).toISOString() },
    { lastActiveAt: new Date(NOW).toISOString() },
  ]) {
    const d = decideWakeAck(input(over))
    assert.equal(d.kind, 'missed', '在场时间戳不应再豁免未确认投递')
  }
})

test('无待确认投递 → idle（正常态不产生任何噪音）', () => {
  assert.equal(decideWakeAck(input({ pendingWakes: [] })).kind, 'idle')
  assert.equal(decideWakeAck(legacyInput({ pendingWakeAt: '' })).kind, 'idle')
})

test('待确认投递的时间戳非法 → idle（不因脏数据误报未进入会话）', () => {
  assert.equal(decideWakeAck(legacyInput({ pendingWakeAt: 'not-a-date' })).kind, 'idle')
  const d = decideWakeAck(input({ pendingWakes: [{ deliveryId: 'd-x', purpose: 'self-turn', sentAt: 'nope' }] }))
  assert.equal(d.kind, 'idle')
  assert.match(d.reason, /时间戳非法/)
})

test('未超时 → pending（继续等，不告警；不是确认）', () => {
  const fresh = new Date(NOW - WAKE_ACK_TIMEOUT_MS + 60_000).toISOString()
  const d = decideWakeAck(input({ pendingWakes: [{ deliveryId: 'd-1', purpose: 'self-turn', sentAt: fresh }] }))
  assert.equal(d.kind, 'pending')
  assert.equal(d.pendingCount, 1)
  assert.ok(d.waitedMs > 0 && d.waitedMs < WAKE_ACK_TIMEOUT_MS)
})

test('边界：恰好等于超时 → 判 missed（等待窗口含端点，避免与 tick 错位漏判）', () => {
  const at = new Date(NOW - WAKE_ACK_TIMEOUT_MS).toISOString()
  const onBoundary = decideWakeAck(input({ pendingWakes: [{ deliveryId: 'd-1', purpose: 'self-turn', sentAt: at }] }))
  assert.equal(onBoundary.kind, 'missed')
  const justUnder = decideWakeAck(input({ pendingWakes: [{ deliveryId: 'd-1', purpose: 'self-turn', sentAt: new Date(NOW - WAKE_ACK_TIMEOUT_MS + 1000).toISOString() }] }))
  assert.equal(justUnder.kind, 'pending')
})

test('结构化列表：全部未超时 → pending；有一条超时为确认 → missed，且只点名超时的那条', () => {
  const fresh = new Date(NOW - 60_000).toISOString()
  const stale = new Date(NOW - WAKE_ACK_TIMEOUT_MS - 60_000).toISOString()
  const d1 = decideWakeAck(input({
    pendingWakes: [{ deliveryId: 'd-fresh', purpose: 'self-turn', sentAt: fresh }],
  }))
  assert.equal(d1.kind, 'pending')
  assert.equal(d1.pendingCount, 1)
  const d2 = decideWakeAck(input({
    pendingWakes: [
      { deliveryId: 'd-fresh', purpose: 'self-turn', sentAt: fresh },
      { deliveryId: 'd-stale', purpose: 'self-turn', sentAt: stale },
    ],
  }))
  assert.equal(d2.kind, 'missed')
  assert.equal(d2.pendingCount, 2)
  assert.deepEqual(d2.missedDeliveryIds, ['d-stale'])
  assert.ok(d2.waitedMs >= WAKE_ACK_TIMEOUT_MS + 60_000 - 1000)
})

test('结构化列表优先于旧单槽：列表全新鲜时即便 legacy pendingWakeAt 很旧也不误报', () => {
  const fresh = new Date(NOW - 60_000).toISOString()
  const d = decideWakeAck(input({
    pendingWakeAt: SENT_ISO,
    pendingWakes: [{ deliveryId: 'd-fresh', purpose: 'self-turn', sentAt: fresh }],
  }))
  assert.equal(d.kind, 'pending')
})

test('legacy 场景：在场证据再多也不能豁免 legacy pending 的超时', () => {
  const d = decideWakeAck(legacyInput({ lastActiveAt: new Date(NOW).toISOString() }))
  assert.equal(d.kind, 'missed')
  assert.deepEqual(d.missedDeliveryIds, ['legacy'])
})

test('queued 语义：全部仍 queued（即便远超时）→ 仍 pending、queuedCount 计入，不算 missed、不是确认', () => {
  const d = decideWakeAck(input({ queuedDeliveryIds: ['d-corpse'] }))
  assert.equal(d.kind, 'pending')
  assert.equal(d.pendingCount, 1)
  assert.equal(d.queuedCount, 1)
  assert.ok(d.waitedMs > WAKE_ACK_TIMEOUT_MS)
})

test('queued 语义：queued 旧条不拖累新鲜非 queued 条（pending）；queued 旧条 + 非 queued 旧条 → missed 只点名非 queued', () => {
  const fresh = new Date(NOW - 60_000).toISOString()
  const stale = new Date(NOW - WAKE_ACK_TIMEOUT_MS - 60_000).toISOString()
  const d1 = decideWakeAck(input({
    pendingWakes: [
      { deliveryId: 'd-old-queued', purpose: 'self-turn', sentAt: stale },
      { deliveryId: 'd-new', purpose: 'self-turn', sentAt: fresh },
    ],
    queuedDeliveryIds: ['d-old-queued'],
  }))
  assert.equal(d1.kind, 'pending')
  assert.equal(d1.pendingCount, 2)
  assert.equal(d1.queuedCount, 1)
  const d2 = decideWakeAck(input({
    pendingWakes: [
      { deliveryId: 'd-old-queued', purpose: 'self-turn', sentAt: stale },
      { deliveryId: 'd-old-stuck', purpose: 'self-turn', sentAt: stale },
    ],
    queuedDeliveryIds: ['d-old-queued'],
  }))
  assert.equal(d2.kind, 'missed')
  assert.equal(d2.pendingCount, 2)
  assert.equal(d2.queuedCount, 1)
  assert.deepEqual(d2.missedDeliveryIds, ['d-old-stuck'])
})

test('queued 清除 / agent idle 或消失（调用方不再报告 queued）→ 超时立刻回到 missed', () => {
  const stale = new Date(NOW - WAKE_ACK_TIMEOUT_MS - 60_000).toISOString()
  const wins = [{ deliveryId: 'd-wait', purpose: 'self-turn', sentAt: stale }]
  const queued = decideWakeAck(input({ pendingWakes: wins, queuedDeliveryIds: ['d-wait'] }))
  assert.equal(queued.kind, 'pending')
  for (const queuedDeliveryIds of [[], undefined]) {
    const d = decideWakeAck(input({ pendingWakes: wins, queuedDeliveryIds }))
    assert.equal(d.kind, 'missed')
    assert.deepEqual(d.missedDeliveryIds, ['d-wait'])
    assert.equal(d.queuedCount, 0)
  }
})

test('legacy 无 messageId 永不 queued 豁免；无有效 deliveryId 的结构化条目也不被 queued 集合豁免', () => {
  const dLegacy = decideWakeAck(legacyInput({ queuedDeliveryIds: ['legacy'] }))
  assert.equal(dLegacy.kind, 'missed')
  assert.equal(dLegacy.queuedCount, 0)
  assert.deepEqual(dLegacy.missedDeliveryIds, ['legacy'])
  const dMissing = decideWakeAck(input({
    pendingWakes: [{ purpose: 'self-turn', sentAt: SENT_ISO }],
    queuedDeliveryIds: ['(missing-delivery-id)', ''],
  }))
  assert.equal(dMissing.kind, 'missed')
  assert.equal(dMissing.queuedCount, 0)
  assert.deepEqual(dMissing.missedDeliveryIds, ['(missing-delivery-id)'])
})

test('正确性条件：超时必须 ≥ 2 个 paceTimer tick（5min）且 < 一个感知周期（60min）', () => {
  const TICK_MS = 5 * 60_000
  const CYCLE_MS = 60 * 60_000
  assert.ok(WAKE_ACK_TIMEOUT_MS >= 2 * TICK_MS, '超时 < 2 个 tick 会与观察窗口错位，可能永远看不到 missed')
  assert.ok(WAKE_ACK_TIMEOUT_MS < CYCLE_MS, '超时 ≥ 一个周期意味着判出时早已静默一小时以上')
})

test('源码级契约：deliverSelfTurnWake 不得把「发出」当成在场/执行证据，且 pending 落盘早于 send', () => {
  const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'activate.ts')
  const code = readFileSync(src, 'utf8')
  const start = code.indexOf('export function deliverSelfTurnWake(')
  const end = code.indexOf('export function scheduleSelfTurn(', start)
  assert.ok(start > 0 && end > start, '找不到 deliverSelfTurnWake 的投递函数边界——契约测试的前提失效，需人工复核')
  const body = code.slice(start, end)
  const saveIdx = body.indexOf('save(state)')
  const persistedIdx = body.indexOf('const persisted = load()')
  const sendIdx = body.indexOf("agent.send(message, 'next-turn', true)")
  assert.ok(saveIdx > 0 && persistedIdx > saveIdx && sendIdx > persistedIdx, '顺序必须是 saveState → 读回自证 → agent.send')
  const tail = body.slice(sendIdx)
  assert.doesNotMatch(tail, /lastActiveAt\s*=/, '投递后不得直接刷 lastActiveAt（投递 ≠ 在场/确认）')
  assert.doesNotMatch(tail, /paceStalledAt\s*=/, '投递后不得清停摆标记（未确认不得抹痕迹）')
  assert.doesNotMatch(tail, /paceSkipStreak\s*=/, '投递后不得清跳过计数（未确认不得抹痕迹）')
  assert.doesNotMatch(tail, /pendingWakeAt\s*=\s*''/, '投递后不得自行清 pending（只有精确匹配确认才清）')
})
