// 验证已打补丁的主记忆插件：只给 whale preset 注入主记忆；别的 preset 被遮蔽/隐藏。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { homedir } from 'node:os'
import { pathToFileURL } from 'node:url'

const home = process.env.DSH_HOME || path.join(homedir(), '.dsh')
const modulePath = path.join(home, 'local-plugins', 'dsh-whale-memory', 'lib', 'index.js')

test('patched dsh-whale-memory is gated to whale preset', { skip: !fs.existsSync(modulePath) && 'local dsh-whale-memory not installed' }, async () => {
  const mod = await import(pathToFileURL(modulePath).href)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-memory-gate-test-'))
  const storeFile = path.join(tmp, 'store.json')
  const state = { sections: [], tools: [], listeners: new Map() }
  const root = {
    inject(names, cb) {
      const ctx = {
        effect(fn) { return fn() },
        systemPrompt: { section(def) { state.sections.push(def); return () => {} } },
        tools: { register(def) { state.tools.push(def); return () => {} } },
      }
      cb(ctx)
    },
    on(event, cb) { if (!state.listeners.has(event)) state.listeners.set(event, []); state.listeners.get(event).push(cb) },
    get(name) {
      if (name === 'agentPresets') return { composedPreset: (ctx) => ctx.preset, presetForSession: () => null }
      return undefined
    },
    effect(fn) { return fn() },
  }
  mod.apply(root, { file: storeFile, onlyPresets: ['whale'] })
  // 主库文件从未被创建/改写（只在读）
  assert.equal(fs.existsSync(path.join(path.dirname(storeFile), 'whale-memory')), false)
  assert.equal(state.sections.length, 1)
  assert.equal(state.sections[0].name, 'whale-memory:longterm')
  assert.ok(state.tools.some(t => t.name === 'memory_remember'))
  assert.ok(state.tools.some(t => t.name === 'memory_recall'))

  const created = state.listeners.get('agent/created') || []
  assert.equal(created.length, 1)

  let whaleRestricted = false
  const whale = { ctx: { preset: 'whale', tools: { restrict() { whaleRestricted = true; return () => {} } }, systemPrompt: { section() { throw new Error('whale should inherit global memory section') } } }, session: {} }
  created[0]({ agent: whale })
  assert.equal(whaleRestricted, false)

  const denied = []
  const shadows = []
  const chat = { ctx: { preset: 'deepweb-chat', tools: { restrict(f) { denied.push(f); return () => {} } }, systemPrompt: { section(def) { shadows.push(def); return () => {} } } }, session: {} }
  created[0]({ agent: chat })
  assert.equal(denied.length, 1)
  assert.deepEqual(denied[0].deny.sort(), ['memory_forget', 'memory_list', 'memory_recall', 'memory_remember'])
  assert.equal(shadows.length, 1)
  assert.equal(shadows[0].name, 'whale-memory:longterm')
  assert.equal(shadows[0].text(), '')
  assert.equal(shadows[0].interpolate, false)
  fs.rmSync(tmp, { recursive: true, force: true })
})
