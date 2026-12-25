// 作用域隔离：会话/项目的记忆不能串到别的会话里。
// 运行：node --test test/
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createMemory } from '../core/memory.mjs'
import { normalize } from '../core/settings.mjs'

const mk = (cfg) => {
  const dir = mkdtempSync(join(tmpdir(), 'memtiers-scope-'))
  const mem = createMemory({ dir, writer: 'dsh', logFile: join(dir, 'audit.log'), cfg })
  return { dir, mem, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('writeTurn keeps sessionId and cwd on every item', () => {
  const { mem, cleanup } = mk()
  try {
    mem.writeTurn([{ text: '会话一的话', speaker: 'user', sessionId: 's1', cwd: 'E:/proj/a' }])
    const items = mem.list('L1')
    assert.equal(items.length, 1)
    assert.equal(items[0].sessionId, 's1')
    assert.equal(items[0].cwd, 'E:/proj/a')
  } finally { cleanup() }
})

test('buildBlock injects only this session and this project', () => {
  const { mem, cleanup } = mk()
  try {
    mem.writeTurn([
      { text: 'ALPHA 只在会话一的暗号', speaker: 'user', sessionId: 's1', cwd: 'E:/proj/a' },
      { text: 'BETA 另一个项目的秘密', speaker: 'user', sessionId: 's2', cwd: 'E:/proj/b' },
      { text: 'GAMMA 同项目另一个会话', speaker: 'user', sessionId: 's3', cwd: 'E:/proj/a' },
    ])
    // 旧数据：没有任何归属 → 全局层，不自动注入
    mem.write({ text: 'DELTA 无归属旧数据', speaker: 'user' })

    const blockA1 = mem.buildBlock(0, { sessionId: 's1', cwd: 'E:/proj/a' })
    assert.match(blockA1, /ALPHA/)
    assert.match(blockA1, /GAMMA/)      // 同项目共享
    assert.doesNotMatch(blockA1, /BETA/)  // 别的项目不进来
    assert.doesNotMatch(blockA1, /DELTA/) // 全局层不自动注入

    const blockB2 = mem.buildBlock(0, { sessionId: 's2', cwd: 'E:/proj/b' })
    assert.match(blockB2, /BETA/)
    assert.doesNotMatch(blockB2, /ALPHA/)
    assert.doesNotMatch(blockB2, /GAMMA/)

    const blockA9 = mem.buildBlock(0, { sessionId: 's9', cwd: 'E:/proj/a' })
    assert.match(blockA9, /ALPHA/)   // 同项目 = 共享
    assert.match(blockA9, /GAMMA/)
    assert.doesNotMatch(blockA9, /BETA/)

    const blockC1 = mem.buildBlock(0, { sessionId: 's1', cwd: 'E:/proj/c' })
    assert.match(blockC1, /ALPHA/)       // 本会话的永远可见
    assert.doesNotMatch(blockC1, /GAMMA/) // 换了项目就不共享

    // 没有任何身份信息（老调用点）→ 退回不筛，避免整块变空
    const blockAll = mem.buildBlock(0, {})
    assert.match(blockAll, /ALPHA/)
    assert.match(blockAll, /DELTA/)
  } finally { cleanup() }
})

test('search defaults to session + project; global must be explicit', async () => {
  // 把 L1 闸门调到很小，organize 才会把这几条原文沉到 DL1（检索只读 DL1/DL2/DL3）
  const { mem, cleanup } = mk({ hotMaxChars: 10 })
  try {
    mem.writeTurn([
      { text: 'ALPHA 只在会话一的暗号', speaker: 'user', sessionId: 's1', cwd: 'E:/proj/a' },
      { text: 'BETA 另一个项目的秘密', speaker: 'user', sessionId: 's2', cwd: 'E:/proj/b' },
      { text: 'GAMMA 同项目另一个会话', speaker: 'user', sessionId: 's3', cwd: 'E:/proj/a' },
    ])
    mem.write({ text: 'DELTA 无归属旧数据', speaker: 'user' })
    await mem.organize()

    const proj = await mem.search('暗号 秘密 会话 数据', {
      depth: 'full', scope: 'project', sessionId: 's1', cwd: 'E:/proj/a', useRerank: false,
    })
    const projText = proj.hits.map((h) => h.text).join('\n')
    assert.match(projText, /ALPHA/)
    assert.match(projText, /GAMMA/)
    assert.doesNotMatch(projText, /BETA/)
    assert.doesNotMatch(projText, /DELTA/)
    assert.ok(proj.hits.every((h) => h.scope === 'session' || h.scope === 'project'))

    const sess = await mem.search('暗号 会话', {
      depth: 'full', scope: 'session', sessionId: 's1', cwd: 'E:/proj/a', useRerank: false,
    })
    assert.deepEqual(sess.hits.map((h) => h.text), ['ALPHA 只在会话一的暗号'])

    const glob = await mem.search('BETA 秘密 数据', {
      depth: 'full', scope: 'global', sessionId: 's1', cwd: 'E:/proj/a', useRerank: false,
    })
    const globText = glob.hits.map((h) => h.text).join('\n')
    assert.match(globText, /BETA/)
    assert.match(globText, /DELTA/)
    assert.equal(glob.scope, 'global')
    const delta = glob.hits.find((h) => /DELTA/.test(h.text))
    assert.equal(delta.scope, 'global')
  } finally { cleanup() }
})

test('settings v2 → v3 migrates the old keepTurns default 0 to 4', () => {
  const old = normalize({ version: 2, compaction: { enabled: true, keepTurns: 0, archiveChars: 1200 } })
  assert.equal(old.config.compaction.keepTurns, 4)
  assert.equal(old.config.version, 3)
  // 新版本里显式选的 0 必须保留
  const explicit = normalize({ version: 3, compaction: { keepTurns: 0 } })
  assert.equal(explicit.config.compaction.keepTurns, 0)
  // 全新配置用新默认值
  const fresh = normalize({})
  assert.equal(fresh.config.compaction.keepTurns, 4)
})
