/**
 * wake-wiring.test.mjs — 投递确认的接线级行为测（真实 apply(ctx) + 捕获 session/event）
 *
 * 为什么必须有这一层：wake-ack.test.mjs 只测纯函数与源码正则，从未驱动
 * index.ts 的 session/event 监听。2026-12 复核的假确认正是发生在这一层：
 * 任何 source.kind === 'dsh-life-core' 的 user/message 都被当成感知圈确认。
 *
 * 本文件只用旧入口 `apply` / `Config` + 真实宿主消息（createUserMessage）与真实
 * 落盘 state.json，因此可以在**未改实现的旧 lib** 上直接跑出行为级红灯。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Config, apply } from '../lib/index.js'
import { scheduleSelfTurn } from '../lib/activate.js'
import { scheduleSleep } from '../lib/sleep.js'

const SID = 'session-11111111-1111-4111-8111-111111111111'
const OTHER_SID = 'session-22222222-2222-4222-8222-222222222222'
const SENT = '2026-12-16T12:00:00.000Z'
const OLD_ACTIVE = '2026-12-15T23:00:00.000Z'
const STALLED = '2026-12-16T01:00:00.000Z'
const SKIP_REASON = '主人消息已在队列（已被叫醒）'

function makeCtx() {
  const handlers = new Map()
  const disposers = []
  const tools = new Map()
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    on: (name, fn) => {
      handlers.set(name, fn)
      return () => {}
    },
    effect: (cb) => {
      const dispose = cb()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
    get: () => undefined,
    tools: { register: (tool) => tools.set(tool.name, tool) },
    agents: { list: () => [] },
  }
  return { ctx, handlers, tools, dispose: () => { for (const d of disposers.splice(0)) d() } }
}

function makeConfig(root, over = {}) {
  return Config({
    injectEnabled: false,
    dedupHourly: true,
    maxTimelineLines: 100,
    incidentPath: join(root, 'incident'),
    taskboardFile: join(root, 'tasks.json'),
    primaryPort: 3080,
    absenceAlertEnabled: false,
    absenceAlertMultiplier: 2,
    ...over,
  })
}

const waitFor = async (predicate, ms = 1000) => {
  const deadline = Date.now() + ms
  while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10))
  return predicate()
}

async function withPlugin(fn, configOver = {}) {
  const root = mkdtempSync(join(tmpdir(), 'lifecore-wake-wiring-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  mkdirSync(join(root, 'life-core'), { recursive: true })
  const f = makeCtx()
  try {
    apply(f.ctx, makeConfig(root, configOver))
    await fn({ root, handlers: f.handlers, statePath: join(root, 'life-core', 'state.json'), logPath: join(root, 'life-core', 'life-log.jsonl') })
  } finally {
    f.dispose()
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  }
}

function writeState(statePath, patch) {
  writeFileSync(statePath, JSON.stringify({
    lastActiveAt: OLD_ACTIVE,
    paceSkipStreak: 2,
    paceStalledAt: STALLED,
    paceLastSkipReason: SKIP_REASON,
    ...patch,
  }, null, 2), 'utf8')
}

const readState = (statePath) => JSON.parse(readFileSync(statePath, 'utf8'))
const readLog = (logPath) => {
  try {
    return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  } catch {
    return []
  }
}
const emit = (handlers, sessionId, data) => handlers.get('session/event')({ id: sessionId, header: { delegationDepth: 0 } }, { type: 'user/message', data })
const msg = (text, source) => createUserMessage({ content: [{ type: 'text', text }], source })

test('接线(红)：existence 同 kind 注入不得清 pending、不得归零停摆痕迹、不得写确认时间线', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    // 旧生产者形状：source 只有 kind（升级前/每小时注入）
    emit(handlers, SID, msg('【存在·生命状态】测试', { kind: 'dsh-life-core' }))
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT, 'pendingWakeAt 被同 kind 的存在注入误清')
    assert.equal(st.paceSkipStreak, 2, '停摆计数被非目标消息归零')
    assert.equal(st.paceStalledAt, STALLED, '停摆标记被非目标消息清除')
    assert.equal(st.paceLastSkipReason, SKIP_REASON)
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0, '非目标消息写了确认时间线')
    assert.notEqual(st.lastActiveAt, OLD_ACTIVE, '一般在场证据仍应刷新（非确认，但不影响 pending）')
  })
})

test('接线(红)：sleep-wake 同 kind 消息不得清 self-turn 的 pending', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    emit(handlers, SID, msg('[life] 睡眠到期，你睡了 5 分钟。', { kind: 'dsh-life-core', purpose: 'sleep-wake' }))
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT)
    assert.equal(st.paceSkipStreak, 2)
    assert.equal(st.paceStalledAt, STALLED)
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0)
  })
})

test('接线(红)：人工脏列表下精确匹配的 A 只移除 A 留 B（只执行一次健康副作用与时间线；正常 register 全局单 active）', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    const a = msg('[life-core] 自我感知 A', { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-A' })
    const b = msg('[life-core] 自我感知 B', { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-B' })
    const bSent = '2026-12-16T12:01:00.000Z'
    const entryA = { deliveryId: 'd-A', messageId: a.id, purpose: 'self-turn', sessionId: SID, sentAt: SENT, attempt: 1 }
    const entryB = { deliveryId: 'd-B', messageId: b.id, purpose: 'self-turn', sessionId: OTHER_SID, sentAt: bSent, attempt: 1 }
    writeState(statePath, { pendingWakeAt: bSent, pendingWakes: [entryA, entryB] })
    emit(handlers, SID, a)
    let st = readState(statePath)
    assert.deepEqual(st.pendingWakes, [entryB], '只应移除 A；B 必须保留')
    assert.equal(st.pendingWakeAt, bSent, '兼容镜像应指向剩余的最近一次投递')
    assert.equal(st.paceSkipStreak, 0)
    assert.equal(st.paceStalledAt, '')
    assert.equal(st.paceLastSkipReason, '')
    let confirms = readLog(logPath).filter((e) => e.kind === 'self-turn')
    assert.equal(confirms.length, 1, '一次确认只写一条时间线')
    assert.match(confirms[0].summary, /写入会话日志/)
    assert.doesNotMatch(confirms[0].summary, /模型已消费|模型已完成/)
    // 重复同 ID：不得再确认、不得再写时间线
    emit(handlers, SID, a)
    st = readState(statePath)
    assert.deepEqual(st.pendingWakes, [entryB])
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 1, '重复事件不得重复确认')
    // 总共只剩 B，且必须带精确匹配才清
    emit(handlers, OTHER_SID, b)
    st = readState(statePath)
    assert.deepEqual(st.pendingWakes, [])
    assert.equal(st.pendingWakeAt, '')
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 2)
  })
})

test('接线(红)：legacy pending（只有 pendingWakeAt）不被旧形态 self-turn 正文消息确认', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    emit(handlers, SID, msg('[life-core] 自我感知（10:00）存在摘要', { kind: 'dsh-life-core' }))
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT, 'legacy pending 不得被无身份旧消息清除')
    assert.equal(st.paceSkipStreak, 2)
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0)
  })
})

test('接线(红)：缺字段/错 session/错 messageId/错 purpose 均不得确认当前 pending', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    const target = msg('[life-core] 自我感知 目标', { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-target' })
    const pending = [{ deliveryId: 'd-target', messageId: target.id, purpose: 'self-turn', sessionId: SID, sentAt: SENT, attempt: 1 }]
    writeState(statePath, { pendingWakeAt: SENT, pendingWakes: pending })
    // 各造一条一条真事件：只有 source 字段/会话/消息 id 的某一项不对
    const badEvents = [
      [SID, msg('[life-core] 自我感知', { kind: 'dsh-life-core', purpose: 'self-turn' })], // 缺 deliveryId
      [SID, msg('[life-core] 自我感知', { kind: 'dsh-life-core', deliveryId: 'd-target' })], // 缺 purpose
      [SID, msg('[life-core] 自我感知', { kind: 'dsh-life-core', purpose: 'sleep-wake', deliveryId: 'd-target' })], // 错 purpose
      [SID, msg('[life-core] 自我感知', { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-other' })], // 错 ID
      [SID, createUserMessage({ content: [{ type: 'text', text: '[life-core] 自我感知' }], source: { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-target' } })], // 错 host messageId（正文与 source 都对）
      [OTHER_SID, target], // 错 session
      [SID, msg('[life-core] 自我感知', { kind: 'user', purpose: 'self-turn', deliveryId: 'd-target' })], // 错 kind
    ]
    for (const [sid, ev] of badEvents) {
      emit(handlers, sid, ev)
      const st = readState(statePath)
      assert.equal(st.pendingWakeAt, SENT, '非法事件清掉了 pendingWakeAt: ' + JSON.stringify(ev.source))
      assert.deepEqual(st.pendingWakes, pending, '非法事件改动了 pendingWakes: ' + JSON.stringify(ev.source))
      assert.equal(st.paceSkipStreak, 2)
    }
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0)
  })
})

test('接线：普通 user 消息仍刷新在场，但不清 pending、不归零 pace 痕迹', async () => {
  await withPlugin(async ({ handlers, statePath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    emit(handlers, SID, msg('普通用户消息', { kind: 'user' }))
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT)
    assert.equal(st.paceSkipStreak, 2)
    assert.equal(st.paceStalledAt, STALLED)
    assert.notEqual(st.lastActiveAt, OLD_ACTIVE)
  })
})

// ── 三个生产者的真实 source 形状（走真实代码路径，不是只看 builder）────────────

test('生产者 source（接线）：existence 每小时注入的真实 pre-step 产物 purpose=existence-inject、无 deliveryId；同事件不清 pending', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    const preStep = handlers.get('agent/pre-step')
    assert.equal(typeof preStep, 'function', 'injectEnabled=true 时应注册 agent/pre-step')
    const decision = await preStep(
      { agent: { session: { id: SID } } },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.equal(decision.kind, 'enter')
    const injected = decision.messages[decision.messages.length - 1]
    assert.ok(injected, 'pre-step enter 决定应携带存在注入消息')
    assert.deepEqual(injected.source, { kind: 'dsh-life-core', purpose: 'existence-inject' })
    assert.equal('deliveryId' in injected.source, false)
    assert.match(injected.content[0].text, /^【存在·生命状态】/)
    emit(handlers, SID, injected)
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT)
    assert.equal(st.paceSkipStreak, 2)
    assert.equal(st.paceStalledAt, STALLED)
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0)
  }, { injectEnabled: true })
})

test('生产者 source（接线）：睡眠到期真实回调产物 purpose=sleep-wake、无 deliveryId；同事件不清 pending', async () => {
  await withPlugin(async ({ root, handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: SENT })
    const sent = []
    const fakeAgent = {
      id: SID,
      session: { seq: 0, eventAt: () => undefined },
      inbox: { nextTurn: [], nextStep: [] },
      send(message, target, wakeup) { sent.push({ message, target, wakeup }) },
    }
    scheduleSleep(fakeAgent, 0, '测试睡眠', join(root, 'incident'), undefined)
    assert.ok(await waitFor(() => sent.length === 1), '睡眠到期回调未发送消息')
    const [c] = sent
    assert.equal(c.target, 'next-turn')
    assert.equal(c.wakeup, true)
    assert.deepEqual(c.message.source, { kind: 'dsh-life-core', purpose: 'sleep-wake' })
    assert.equal('deliveryId' in c.message.source, false)
    assert.match(c.message.content[0].text, /^\[life\] 睡眠到期/)
    emit(handlers, SID, c.message)
    const st = readState(statePath)
    assert.equal(st.pendingWakeAt, SENT, '睡眠唤醒清掉了 self-turn pending')
    assert.equal(st.paceSkipStreak, 2)
    assert.equal(st.paceStalledAt, STALLED)
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn').length, 0)
  })
})

test('生产者 source（接线）+ 端到端：scheduleSelfTurn 真实到期 → 随机 deliveryId/purpose=self-turn 的落盘消息 → 精确事件确认清 pending', async () => {
  await withPlugin(async ({ handlers, statePath, logPath }) => {
    writeState(statePath, { pendingWakeAt: '', pendingWakes: [], paceSkipStreak: 0, paceStalledAt: '', paceLastSkipReason: '' })
    const sent = []
    const fakeAgent = {
      id: SID,
      session: { seq: 0, eventAt: () => undefined },
      inbox: { nextTurn: [], nextStep: [] },
      send(message, target, wakeup) { sent.push({ message, target, wakeup }) },
    }
    scheduleSelfTurn(fakeAgent, 0, '测试圈', undefined, undefined, undefined)
    assert.ok(await waitFor(() => sent.length === 1), 'scheduleSelfTurn 到期回调未发送消息')
    const [c] = sent
    assert.equal(c.target, 'next-turn')
    assert.equal(c.wakeup, true)
    assert.equal(c.message.source.kind, 'dsh-life-core')
    assert.equal(c.message.source.purpose, 'self-turn')
    assert.match(c.message.source.deliveryId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    const afterSend = readState(statePath)
    assert.equal(afterSend.pendingWakes.length, 1, '发送成功后必须留着待确认（发出≠确认）')
    assert.equal(afterSend.pendingWakes[0].deliveryId, c.message.source.deliveryId)
    assert.equal(afterSend.pendingWakes[0].messageId, c.message.id, 'pending 必须绑定宿主 message.id')
    assert.equal(afterSend.pendingWakes[0].sessionId, SID)
    assert.equal(afterSend.pendingWakeAt, afterSend.pendingWakes[0].sentAt)
    assert.equal(afterSend.lastSelfTurnAt, afterSend.pendingWakes[0].sentAt)
    assert.equal(readLog(logPath).filter((e) => /写入会话日志/.test(e.summary)).length, 0, '未收到确认事件前不得写确认')
    emit(handlers, SID, c.message)
    const confirmed = readState(statePath)
    assert.deepEqual(confirmed.pendingWakes, [])
    assert.equal(confirmed.pendingWakeAt, '')
    assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn' && /写入会话日志并进入本轮/.test(e.summary)).length, 1)
  })
})

test('重启恢复（接线）：新插件实例只从 state.json 重新加载 → 精确事件仍清 pending；旧形态事件仍不清', async () => {
  await withPlugin(async ({ root, statePath, logPath }) => {
    const target = msg('[life-core] 自我感知 重启目标', { kind: 'dsh-life-core', purpose: 'self-turn', deliveryId: 'd-restart' })
    const pending = [{ deliveryId: 'd-restart', messageId: target.id, purpose: 'self-turn', sessionId: SID, sentAt: SENT, attempt: 1 }]
    writeState(statePath, { pendingWakeAt: SENT, pendingWakes: pending })
    const f2 = makeCtx()
    try {
      apply(f2.ctx, makeConfig(root))
      const emit2 = f2.handlers.get('session/event')
      emit2({ id: SID, header: { delegationDepth: 0 } }, { type: 'user/message', data: msg('[life-core] 自我感知 旧形态', { kind: 'dsh-life-core' }) })
      assert.deepEqual(readState(statePath).pendingWakes, pending, '重启后旧形态消息不得清 pending')
      emit2({ id: SID, header: { delegationDepth: 0 } }, { type: 'user/message', data: target })
      const st = readState(statePath)
      assert.deepEqual(st.pendingWakes, [])
      assert.equal(st.pendingWakeAt, '')
      assert.equal(readLog(logPath).filter((e) => e.kind === 'self-turn' && /写入会话日志并进入本轮/.test(e.summary)).length, 1)
    } finally {
      f2.dispose()
    }
  })
})
