/**
 * inbox-diag.test.mjs — 感知圈「跳过时留痕 inbox 形状」的诊断函数（2026-12-05 · lh-05b20e65）
 *
 * 为什么它需要测试：这段代码的唯一价值是「下次复现时能读出队列里那条消息是谁放的」。
 * 如果它读不出 `source.kind`（元素结构不是我以为的那样），诊断就永远输出 `?`，等于没加
 * —— 而那种失效**没有任何迹象**，只在真复现时才发现，那时又白等两小时。
 * 所以用 `createUserMessage` 的**真产出**喂它，不手搓样本。
 *
 * ⚠ 天花板：本组只证明「函数能从消息里读出 source.kind」。
 * 它**不能**证明「闸门该按 source.kind 分流」——那要改判定逻辑，是下一步（先观测后修）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { describeInbox } from '../lib/activate.js'

/** 造一个只带 inbox 的假 agent（describeInbox 只读 agent.inbox） */
function agentWith(inbox) {
  return { inbox }
}

test('describeInbox：空 inbox ⇒ nextTurn=0 nextStep=0，前3条来源为 -', () => {
  const s = describeInbox(agentWith({ nextTurn: [], nextStep: [] }))
  assert.match(s, /nextTurn=0/)
  assert.match(s, /nextStep=0/)
  assert.match(s, /前3条来源=-/)
})

test('describeInbox：缺 inbox ⇒ 不抛，退化成 0 / 0', () => {
  const s = describeInbox({})
  assert.match(s, /nextTurn=0/)
  assert.match(s, /nextStep=0/)
})

test('describeInbox：真产出（dsh-life-core 自己发的唤醒）⇒ 读出 source.kind', () => {
  const msg = createUserMessage({
    content: [{ type: 'text', text: '睡眠到期自我唤醒' }],
    source: { kind: 'dsh-life-core' },
  })
  const s = describeInbox(agentWith({ nextTurn: [msg], nextStep: [] }))
  assert.match(s, /nextTurn=1/)
  assert.match(
    s,
    /前3条来源=dsh-life-core/,
    '读不出 source.kind ⇒ 诊断永远输出 ? ⇒ 这次改动没有价值',
  )
})

test('对照：主人来源的消息读成 user（与自发的区分开）', () => {
  const msg = createUserMessage({
    content: [{ type: 'text', text: '主人说的话' }],
    source: { kind: 'user' },
  })
  const s = describeInbox(agentWith({ nextTurn: [msg], nextStep: [] }))
  assert.match(s, /前3条来源=user/)
  assert.doesNotMatch(s, /dsh-life-core/)
})

test('尸体样本：自己发的唤醒满足「inbox 非空」——这正是 2026-12-05 自锁的分歧点', () => {
  // 闸门只问「inbox 里有没有东西」（activate.ts 的可打断性分支），不问来源。
  // life-core 自己往 next-turn 写唤醒 ⇒ 下一圈闸门看到非空 ⇒ 判定「已被叫醒」⇒ 跳过
  // ⇒ 跳过时什么都不执行 ⇒ 那条消息不被消费 ⇒ 再跳过。
  // 本测试只钉住「来源能被读出来」这个观测前提；要不要据此改闸门是下一步的裁决。
  const selfWake = createUserMessage({
    content: [{ type: 'text', text: '自我感知圈' }],
    source: { kind: 'dsh-life-core' },
  })
  const s = describeInbox(agentWith({ nextTurn: [selfWake], nextStep: [] }))
  assert.match(s, /dsh-life-core/, '若闸门按 source.kind 分流，这类消息本该被排除')
})

test('describeInbox：前 3 条上限（队列很长时不把时间线写爆）', () => {
  const msgs = Array.from({ length: 9 }, () => createUserMessage({
    content: [{ type: 'text', text: 'x' }],
    source: { kind: 'user' },
  }))
  const s = describeInbox(agentWith({ nextTurn: msgs, nextStep: [] }))
  assert.match(s, /nextTurn=9/, '条数给全量')
  assert.equal((s.match(/user/g) || []).length, 3, '但来源只列前 3 条')
})

test('describeInbox：畸形元素（无 source / null）⇒ 来源记 ?，不抛', () => {
  const s = describeInbox(agentWith({ nextTurn: [null, {}, { source: {} }], nextStep: [] }))
  assert.match(s, /前3条来源=\?,?/)
  assert.match(s, /nextTurn=3/)
})
