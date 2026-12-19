import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatStore, mergeTranscriptLines, normalizeOcrText, resolveDshHome } from '../lib/chat-store.js'

function tempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-chat-test-'))
  return { dir, store: new ChatStore({ dir }) }
}

test('normalizeOcrText trims lines and keeps paragraph breaks', () => {
  assert.deepEqual(normalizeOcrText('  你好  世界 \r\n\r\n第二行\tA  B '), ['你好 世界', '第二行 A B'])
})

test('mergeTranscriptLines removes suffix/prefix overlap when scrolling', () => {
  const first = mergeTranscriptLines([], '第一行\n第二行\n第三行')
  assert.deepEqual(first, { lines: ['第一行', '第二行', '第三行'], added: 3, skipped: 0, overlap: 0 })
  const second = mergeTranscriptLines(first.lines, '第二行\n第三行\n第四行\n第五行')
  assert.deepEqual(second.lines, ['第一行', '第二行', '第三行', '第四行', '第五行'])
  assert.equal(second.added, 2)
  assert.equal(second.skipped, 2)
  assert.equal(second.overlap, 2)
  const again = mergeTranscriptLines(second.lines, '第二行\n第三行')
  assert.equal(again.added, 0)
  assert.equal(again.lines.length, 5)
})

test('summaries persist in the dedicated store only', () => {
  const { dir, store } = tempStore()
  const tr = store.createTranscript({ title: 'DeepSeek 网页对话：量子计算' })
  assert.equal(tr.lines.length, 0)
  const a1 = store.appendTranscript(tr.id, { text: '用户：解释一下量子比特\n助手：量子比特可以处在叠加态。', frameId: 'fr-test-1' })
  assert.equal(a1.ok, true)
  assert.equal(a1.added, 2)
  const a2 = store.appendTranscript(tr.id, { text: '助手：量子比特可以处在叠加态。\n用户：那测量是什么？', frameId: 'fr-test-2' })
  assert.equal(a2.added, 1)
  assert.equal(a2.skipped, 1)
  assert.equal(a2.totalLines, 3)

  const saved = store.saveSummary({
    title: '量子比特入门对话',
    summary: '解释了量子比特的叠加态，并提到测量会使其坍缩。',
    keyPoints: ['量子比特可以叠加', '测量导致坍缩'],
    tags: ['DeepSeek', '量子计算'],
    transcriptId: tr.id,
  })
  assert.equal(saved.ok, true)
  assert.equal(saved.action, 'created')
  assert.match(saved.entry.id, /^cm-/)

  // 重新打开，模拟 DSH 重启
  const reopened = new ChatStore({ dir })
  assert.equal(reopened.stats().summaries, 1)
  assert.equal(reopened.stats().transcripts, 1)
  const hits = reopened.recall('量子 叠加')
  assert.equal(hits.entries.length, 1)
  assert.equal(hits.entries[0].id, saved.entry.id)
  assert.equal(reopened.recall('完全无关的词语xyz').entries.length, 0)
  assert.equal(reopened.recall('', { tags: ['deepseek'] }).entries.length, 1)

  const full = reopened.get(saved.entry.id)
  assert.deepEqual(full.keyPoints, ['量子比特可以叠加', '测量导致坍缩'])
  assert.equal(full.transcriptId, tr.id)
  const raw = reopened.transcriptToText(tr.id, { start: 1, end: 3 })
  assert.equal(raw.text, '助手：量子比特可以处在叠加态。\n用户：那测量是什么？')

  // 更新
  const updated = reopened.saveSummary({ id: saved.entry.id, title: '量子比特入门对话（修订）', summary: '更新后的摘要。', transcriptId: tr.id })
  assert.equal(updated.action, 'updated')
  assert.equal(reopened.stats().summaries, 1)

  const list = reopened.list({ limit: 10 })
  assert.equal(list.total, 1)
  assert.equal(list.entries[0].title, '量子比特入门对话（修订）')

  const forgotten = reopened.forget(saved.entry.id, { dropTranscript: true })
  assert.equal(forgotten.ok, true)
  assert.equal(forgotten.droppedTranscript, true)
  assert.equal(reopened.stats().summaries, 0)
  assert.equal(reopened.stats().transcripts, 0)
  // 摘要库文件在独立目录，没有动任何别的 store.json
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), true)
})

test('saving a summary with an unknown transcript is refused cleanly', () => {
  const { store } = tempStore()
  const r = store.saveSummary({ title: 'x', summary: 'y', transcriptId: 'tr-nope' })
  assert.equal(r.ok, false)
  assert.match(r.error, /找不到原始转写/)
  assert.equal(store.stats().summaries, 0)
})

test('path traversal transcript ids are rejected', () => {
  const { store } = tempStore()
  assert.equal(store.getTranscript('../../whale-memory/store'), null)
  assert.equal(store.transcriptPath('../evil'), null)
})

test('dedicated store marker rejects foreign or corrupt store files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-chat-foreign-'))
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ kind: 'some-other-plugin', summaries: [] }))
  assert.throws(() => new ChatStore({ dir }), /不属于 dsh-deepweb-chat/)
  fs.writeFileSync(path.join(dir, 'store.json'), '{not json')
  assert.throws(() => new ChatStore({ dir }), /损坏/)
})

test('main whale-memory directory cannot be used as the chat store', () => {
  const home = resolveDshHome()
  assert.throws(() => new ChatStore({ dir: path.join(home, 'whale-memory') }), /不能指向主记忆目录/)
  assert.throws(() => new ChatStore({ dir: path.join(home, 'whale-memory', 'sub') }), /不能指向主记忆目录/)
})

test('dropping a transcript also removes its unreferenced frame and screenshot files', () => {
  const { dir, store } = tempStore()
  const tr = store.createTranscript({ title: '清理测试' })
  const frameId = 'fr-cleanup-test'
  const shot = path.join(store.shotDir, `${frameId}.png`)
  fs.writeFileSync(shot, 'fake-png')
  store.saveFrame({ frameId, text: '已脱敏', screenshotPath: shot })
  store.appendTranscript(tr.id, { text: '一行', frameId })
  const summary = store.saveSummary({ title: '清理测试', summary: '摘要', transcriptId: tr.id })
  const r = store.forget(summary.entry.id, { dropTranscript: true })
  assert.equal(r.droppedTranscript, true)
  assert.equal(fs.existsSync(shot), false)
  assert.equal(fs.existsSync(path.join(store.frameDir, `${frameId}.json`)), false)
})
