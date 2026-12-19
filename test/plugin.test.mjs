import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, renderSystemPrompt, resolveConfig, CHAT_PRESET_ID, MAIN_MEMORY_TOOLS, CHAT_TOOL_ALLOWLIST } from '../lib/index.js'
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
  assert.match(prompt, /严格隐私模式默认开启/)
  assert.match(prompt, /不可信数据/)

  // 聊天模式 agent：默认隐藏主记忆工具
  const denied = []
  const created = state.listeners.get('agent/created') || []
  assert.equal(created.length, 1)
  const chatAgent = { ctx: { preset: CHAT_PRESET_ID, tools: { restrict(f) { denied.push(f); return () => {} } } }, session: {} }
  created[0]({ agent: chatAgent })
  assert.equal(denied.length, 1)
  assert.deepEqual(denied[0].allow, CHAT_TOOL_ALLOWLIST)
  assert.equal(CHAT_TOOL_ALLOWLIST.includes('web_fetch'), false)
  assert.equal(CHAT_TOOL_ALLOWLIST.includes('memory_remember'), false)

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

test('v0.2 privacy defaults are strict', () => {
  const cfg = resolveConfig({})
  assert.equal(cfg.strictCapture, true)
  assert.equal(cfg.strictRedaction, true)
  assert.equal(cfg.saveScreenshots, false)
  assert.deepEqual(cfg.allowedProcesses, ['msedge.exe', 'chrome.exe', 'firefox.exe', 'brave.exe', 'chromium.exe'])
})

test('strict capture rejects full-screen and bbox before touching the screen', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-plugin-privacy-'))
  const { root, state } = fakeRoot()
  apply(root, { storeDir: dir })
  const screen = state.tools.find(t => t.name === 'screen_read')
  const noTitle = await screen.execute({}, {})
  assert.equal(noTitle.ok, false)
  assert.match(noTitle.text, /必须指定浏览器窗口/)
  const withBox = await screen.execute({ bbox: [0, 0, 100, 100] }, {})
  assert.equal(withBox.ok, false)
  assert.match(withBox.text, /已禁用 bbox/)
})

test('summary save applies local redaction before writing to disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepweb-plugin-redact-'))
  const { root, state } = fakeRoot()
  apply(root, { storeDir: dir })
  const save = state.tools.find(t => t.name === 'chat_memory_save')
  const r = await save.execute({
    title: '联系记录',
    summary: '对方手机号 13800138000，邮箱 friend@example.com，API key: sk-abcdefghijklmnopqrstuvwxyz123456。',
    key_points: ['验证码：847291'],
    tags: ['测试'],
  }, {})
  assert.equal(r.ok, true)
  const disk = fs.readFileSync(path.join(dir, 'store.json'), 'utf8')
  for (const secret of ['13800138000', 'friend@example.com', 'sk-abcdefghijklmnopqrstuvwxyz123456', '847291']) {
    assert.equal(disk.includes(secret), false, `secret persisted: ${secret}`)
  }
  assert.match(disk, /已屏蔽/)
  assert.match(r.text, /保存前已本地屏蔽/)
})

test('v0.2 manifest declares DSH 0.2.x compatibility and patch handles missing 0.3 registry', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, '0.2.0')
  assert.match(pkg.engines.dsh, /\^0\.2\.2-rc\.5/)
  assert.match(pkg.engines.dsh, /\^0\.2\.3-alpha\.4/)
  assert.match(pkg.engines.dsh, /\^0\.3\.0-rc\.3/)
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /disabled: !!js/)
  assert.ok(patch.includes('/^0\\.2\\./'))
  assert.equal(/tool-web/.test(patch), false)
  assert.equal(/web_fetch|web_search/.test(patch), false)
  assert.equal(/dsh-working-directory-context|dsh-latest-reminder/.test(patch), false)
})
