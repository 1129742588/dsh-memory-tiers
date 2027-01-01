import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate } from 'node:timers/promises'
import { createMemory } from '../core/memory.mjs'
import { apply } from '../core/index.mjs'
import { DEFAULT_DATA_SUBDIR } from '../core/settings.mjs'

function fixture(t, dispose = () => {}) {
  const home = mkdtempSync(join(tmpdir(), 'tiers-forget-'))
  t.after(() => {
    try { dispose() } finally { rmSync(home, { recursive: true, force: true }) }
  })
  const open = () => createMemory({ dir: join(home, DEFAULT_DATA_SUBDIR), writer: 'dsh' })
  return { home, open }
}

const row = text => ({ speaker: 'user', channel: 'dialog', scene: 'dsh', text })
const target = '我的演练项目叫雾杉桥。'
const other = '我喜欢喝绿茶。'

test('full 查到待整理和已整理的 L1，按返回的 id 遗忘后只移除目标', async t => {
  const { open } = fixture(t)
  const m = open()
  const { ids } = m.writeTurn([row(target), row(other)])
  const query = (mem, depth, scene = 'dsh') => mem.search('雾杉桥', { depth, scene })
  assert.deepEqual((await query(m, 'full')).hits.map(h => h.id), [ids[0]])
  assert.ok((await m.organize()).ok)

  const next = open()
  assert.ok(next.buildBlock().includes('雾杉桥'))
  for (const depth of ['summary', 'detail']) assert.deepEqual((await query(next, depth)).hits, [])
  assert.deepEqual((await query(next, 'full', 'work')).hits, [])
  const { hits } = await query(next, 'full')
  assert.deepEqual(hits.map(h => [h.id, h.layer]), [[ids[0], 'L1']])
  next.forget(hits[0].id)
  assert.ok((await next.organize()).ok)

  const after = open()
  assert.deepEqual(after.list().map(r => r.text), [other])
  assert.deepEqual((await query(after, 'full')).hits, [])
  assert.ok(!after.buildBlock().includes('雾杉桥'))
  assert.ok(after.buildBlock().includes('绿茶'))
})

test('full 包括 L2；整理期间同一 id 在 L1 和 L2 只返回一次', async t => {
  const { home, open } = fixture(t)
  const m = open()
  m.writeTurn([row(target)])
  assert.ok((await m.organize()).ok)
  const [entry] = m.list('L1')
  const items = [{ ...entry, layer: 'L2' }]
  writeFileSync(join(home, DEFAULT_DATA_SUBDIR, 'L2.json'), JSON.stringify({ version: 2, items }))
  const { hits } = await open().search('雾杉桥', { depth: 'full' })
  assert.deepEqual(hits.map(h => [h.id, h.layer]), [[entry.id, 'L2']])
})

test('工具遗忘回合结束后不从请求、检索结果或答复重新采集原文', async t => {
  const previous = process.env.DSH_HOME
  const tools = new Map()
  const events = new Map()
  const dispose = []
  const { home, open } = fixture(t, () => {
    for (const stop of dispose) stop()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  process.env.DSH_HOME = home
  apply({
    tools: { register: tool => tools.set(tool.name, tool) },
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
    effect(fn) { const stop = fn(); if (typeof stop === 'function') dispose.push(stop) },
  })
  const emit = (type, data) => events.get('session/event')({ id: 'demo' }, { type, data })
  const call = async (name, args) => {
    emit('tool/call', { name, callId: name, arguments: JSON.stringify(args) })
    const content = await tools.get(name).execute(args)
    emit('tool/result', { callId: name, message: { content } })
    return content
  }
  const m = open()
  const { ids } = m.writeTurn([row(target), row(other)])
  assert.ok((await m.organize()).ok)
  emit('user/message', { source: { kind: 'user' }, content: '请忘掉雾杉桥' })
  const found = await call('memory_search', { query: '雾杉桥', depth: 'full' })
  assert.ok(found.includes('[' + ids[0] + ']'), found)
  await call('memory_forget', { id: ids[0] })
  emit('assistant/message', { content: '已提交遗忘雾杉桥。' })
  emit('turn/end', {})
  await setImmediate()
  const after = open()
  assert.deepEqual(after.list().map(r => r.text), [other])
  assert.ok(!after.buildBlock().includes('雾杉桥'))

  // 下一轮恢复采集，失败的工具调用也不应触发跳过。
  emit('user/message', { source: { kind: 'user' }, content: '换个话题' })
  emit('tool/call', { name: 'memory_forget', callId: 'failed' })
  emit('tool/result', { callId: 'failed', message: { isError: true, content: '失败' } })
  emit('turn/end', {})
  await setImmediate()
  assert.ok(open().buildBlock().includes('换个话题'))
})
