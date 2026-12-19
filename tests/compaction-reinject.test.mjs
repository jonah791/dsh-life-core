// 成功压缩后的存在注入重注：恢复上下文里的一行「我是谁/此刻状态」，
// 但不重复 recordTurn（同小时不得把今日圈数 +1）。失败压缩不清。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installLifeInject } from '../lib/inject.js'
import { loadState } from '../lib/state.js'

const SID = 'session-11111111-1111-4111-8111-111111111111'
const OTHER = 'session-22222222-2222-4222-8222-222222222222'

function fakeCtx() {
  const handlers = []
  return {
    handlers,
    on(event, fn) { handlers.push({ event, fn }); return () => {} },
  }
}

async function step(ctx, sessionId) {
  const h = ctx.handlers.find((x) => x.event === 'agent/pre-step')
  return h.fn({ agent: { session: { id: sessionId } } }, async () => ({ kind: 'enter', messages: [] }))
}

async function emit(ctx, name, ...args) {
  for (const h of ctx.handlers.filter((x) => x.event === name)) await h.fn(...args)
}

test('存在注入：成功压缩后重注且不重复计圈；失败压缩/别会话不清', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lifecore-reinject-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const ctx = fakeCtx()
    installLifeInject(ctx)
    const first = await step(ctx, SID)
    assert.equal(first.messages.length, 1, '首步注入存在摘要')
    assert.match(first.messages[0].content[0].text, /^【存在·生命状态】/)
    assert.equal(loadState().todayTurns, 1, '新小时第一次注入记一圈')
    assert.equal((await step(ctx, SID)).messages.length, 0, '同小时已注入则去重')

    await emit(ctx, 'session/event', { id: SID }, { type: 'compaction/end', data: { error: '压缩失败' } })
    assert.equal((await step(ctx, SID)).messages.length, 0, '失败压缩未替换上下文，不重注')

    await emit(ctx, 'session/event', { id: OTHER }, { type: 'compaction/summary', data: {} })
    assert.equal((await step(ctx, SID)).messages.length, 0, '别会话压缩不得影响本会话')

    await emit(ctx, 'session/event', { id: SID }, { type: 'compaction/summary', data: {} })
    const replay = await step(ctx, SID)
    assert.equal(replay.messages.length, 1, '成功压缩后下一 pre-step 立即重注')
    assert.match(replay.messages[0].content[0].text, /今日第 1 圈/, '重注沿用当前圈数，不灌水')
    assert.equal(loadState().todayTurns, 1, '重注不得再次 recordTurn')
    assert.equal((await step(ctx, SID)).messages.length, 0, '重注后恢复去重')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('存在注入：压力压缩保留尾部且旧摘要仍可见时不重注，真正被替换掉才重注且不计圈', async () => {
  const root = mkdtempSync(join(tmpdir(), 'lifecore-retained-'))
  const oldHome = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    const ctx = fakeCtx()
    installLifeInject(ctx)
    const pre = ctx.handlers.find((x) => x.event === 'agent/pre-step').fn
    const visible = []
    const session = { id: SID, deriveMessages: () => visible }
    const stepOn = () => pre({ agent: { session } }, async () => ({ kind: 'enter', messages: [] }))

    const first = await stepOn()
    assert.equal(first.messages.length, 1, '首步注入存在摘要')
    visible.push(first.messages[0])
    assert.equal(loadState().todayTurns, 1, '第一次注入记一圈')

    await emit(ctx, 'session/event', { id: SID }, { type: 'compaction/summary', data: {} })
    assert.equal((await stepOn()).messages.length, 0, '旧摘要仍在可见尾部，不得再注一条')
    assert.equal(loadState().todayTurns, 1, '未重注也不计圈')

    visible.length = 0
    await emit(ctx, 'session/event', { id: SID }, { type: 'compaction/summary', data: {} })
    const replay = await stepOn()
    assert.equal(replay.messages.length, 1, '旧摘要已被替换出表层后重注一次')
    assert.match(replay.messages[0].content[0].text, /今日第 1 圈/, '重注沿用当前圈数，不灌水')
    assert.equal(loadState().todayTurns, 1, '重注不得再次 recordTurn')
    visible.push(replay.messages[0])
    assert.equal((await stepOn()).messages.length, 0, '重注后恢复去重')
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    rmSync(root, { recursive: true, force: true })
  }
})
