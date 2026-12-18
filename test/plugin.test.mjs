import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, renderSystemPrompt, resolveConfig, CHAT_PRESET_ID, MAIN_MEMORY_TOOLS } from '../lib/index.js'
import { ChatStore } from '../lib/chat-store.js'

function fakeRoot() {
  const state = {
    sections: [], tools: [], listeners: new Map(), guards: new Map(), injections: [], effects: [],
    services: { agentPresets: { composedPreset: (ctx) => ctx.preset } },
  }
  const root = {
    inject(names, cb) {
      const ctx = {
        effect(fn, label) { const d = fn(); state.effects.push(d); return d },
        systemPrompt: { section(def) { state.sections.push(def); return () => { const i = state.sections.indexOf(def); if (i >= 0) state.sections.splice(i, 1) } } },
        tools: { register(def) { state.tools.push(def); return () => { const i = state.tools.indexOf(def); if (i >= 0) state.tools.splice(i, 1) } } },
      }
      state.injections.push(names.join(','))
      cb(ctx)
    },
    on(event, cb) { if (!state.listeners.has(event)) state.listeners.set(event, []); state.listeners.get(event).push(cb) },
    get(name) { return name === 'agentPresets' ? state.services.agentPresets : undefined },
    effect(fn) { const d = fn(); state.effects.push(d); return d },
  }
  return { root, state }
}

test('plugin registers isolated chat memory + screen tools in its own preset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-plugin-test-'))
  const { root, state } = fakeRoot()
  apply(root, { storeDir: dir })
  const toolNames = state.tools.map(t => t.name)
  assert.deepEqual(toolNames.sort(), [
    'chat_memory_forget', 'chat_memory_get', 'chat_memory_list', 'chat_memory_recall', 'chat_memory_save',
    'chat_transcript_append', 'chat_transcript_read', 'screen_read',
  ])
  assert.equal(toolNames.includes('memory_remember'), false)
  assert.equal(state.sections.length, 1)
  assert.equal(state.sections[0].complete, true)
  assert.equal(state.sections[0].name, 'deepweb-chat:persona-memory')
  const prompt = state.sections[0].text()
  assert.match(prompt, /聊天模式专属记忆/)
  assert.match(prompt, /whale-chat-memory/)
  assert.match(prompt, /当前还没有摘要/)

  // 聊天模式 agent：默认隐藏主记忆工具
  const denied = []
  const created = state.listeners.get('agent/created') || []
  assert.equal(created.length, 1)
  const chatAgent = { ctx: { preset: CHAT_PRESET_ID, tools: { restrict(f) { denied.push(f); return () => {} } } }, session: {} }
  created[0]({ agent: chatAgent })
  assert.equal(denied.length, 1)
  assert.deepEqual(denied[0].deny, MAIN_MEMORY_TOOLS)

  // 若被误挂到别的 preset，不限制别的 preset 的工具
  const other = { ctx: { preset: 'whale', tools: { restrict() { throw new Error('should not restrict whale') } } }, session: {} }
  created[0]({ agent: other })

  // 用真实 store 写一条摘要后，提示词动态更新，且只出现在聊天模式 store
  const store = new ChatStore({ dir })
  const tr = store.createTranscript({ title: '测试网页对话' })
  store.appendTranscript(tr.id, { text: '用户：测试\n助手：收到' })
  store.saveSummary({ title: '测试摘要', summary: '这是聊天模式自己的摘要。', tags: ['测试'], transcriptId: tr.id })
  const updated = renderSystemPrompt(store, resolveConfig({ storeDir: dir }))
  assert.match(updated, /测试摘要/)
  assert.match(updated, /cm-/)
  assert.equal(fs.existsSync(path.join(dir, 'store.json')), true)
})
