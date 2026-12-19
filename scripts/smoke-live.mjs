// 实际调用插件注册的工具：截一个可见窗口 → OCR → 本地脱敏 → 转写去重 → 专属摘要 CRUD。
// 默认抓 Edge（msedge.exe，窗口标题包含 Edge）；也可用环境变量指定一个可见的测试窗口：
//   $env:SMOKE_PROCESS='systemsettings.exe'; $env:SMOKE_WINDOW_TITLE='设置'
// 用法：ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/smoke-live.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

const sections = []
const tools = new Map()
const listeners = new Map()
const root = {
  inject(names, cb) {
    const ctx = {
      effect(fn) { const d = fn(); return d },
      systemPrompt: { section(def) { sections.push(def); return () => {} } },
      tools: { register(def) { tools.set(def.name, def); return () => {} } },
    }
    cb(ctx)
  },
  on(event, cb) { if (!listeners.has(event)) listeners.set(event, []); listeners.get(event).push(cb) },
  get() { return undefined },
  effect(fn) { return fn() },
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-live-'))
const smokeProcess = (process.env.SMOKE_PROCESS || 'msedge.exe').toLowerCase()
const smokeTitle = process.env.SMOKE_WINDOW_TITLE || 'Edge'
apply(root, { storeDir: dir, allowedProcesses: [smokeProcess], saveScreenshots: false })

const call = async (name, args = {}) => {
  const def = tools.get(name)
  assert.ok(def, `missing tool ${name}`)
  const value = await def.execute(args, {})
  assert.equal(value.ok, true, `${name} failed: ${value.text}`)
  return value
}

const r1 = await call('screen_read', { window_title: smokeTitle, title: 'live smoke' })
console.log('screen_read frame:', r1.frameId, 'transcript:', r1.transcriptId, 'size:', r1.width, 'x', r1.height)
assert.equal(r1.screenshotPath, undefined, 'screenshot should not be persisted by default')
console.log('OCR sample:', r1.text.split('\n').slice(-6).join(' | ').slice(0, 220))
// 同一帧再追加一次，应当全部按行去重
const r2 = await call('chat_transcript_append', { transcript_id: r1.transcriptId, frame_id: r1.frameId })
assert.equal(r2.addedLines, 0, 'same frame should be fully deduplicated')
// 同屏重新截图会有一点点 OCR/界面状态抖动，允许少量变动行，但不应整屏重复
const r3 = await call('screen_read', { window_title: smokeTitle, transcript_id: r1.transcriptId })
console.log('second live capture:', '+', r3.addedLines, 'lines, skipped', r2.skippedLines, 'on same-frame reappend')
assert.ok(r3.addedLines < r2.totalLines, 'second capture of same window should mostly deduplicate')
const raw = await call('chat_transcript_read', { transcript_id: r1.transcriptId, start: 0, limit: 5 })
console.log('raw lines total:', raw.totalLines)
const saved = await call('chat_memory_save', { title: 'live smoke', summary: '屏幕 OCR 冒烟测试摘要。', tags: ['smoke'], transcript_id: r1.transcriptId })
const recalled = await call('chat_memory_recall', { query: '冒烟测试' })
assert.equal(recalled.count, 1)
const got = await call('chat_memory_get', { id: saved.id })
assert.match(got.text, /冒烟测试摘要/)
const listed = await call('chat_memory_list', {})
assert.equal(listed.total, 1)
const forgotten = await call('chat_memory_forget', { id: saved.id, drop_transcript: true })
assert.equal(forgotten.droppedTranscript, true)
console.log('LIVE SMOKE OK', dir)
fs.rmSync(dir, { recursive: true, force: true })
