/**
 * dsh-deepweb-chat — 聊天模式插件（宿主半侧）
 *
 * 只在「聊天模式 / deepweb-chat」preset 里挂载：
 *   1. systemPrompt 一节：只展示本模式专属摘要索引
 *   2. screen_read 等工具：本机截屏 + Windows OCR（不碰 cookie/token/内部接口）
 *   3. chat_memory_* 工具：读写 $DSH_HOME/whale-chat-memory（与主鲸鱼娘记忆隔离）
 *   4. 额外隔离保险：在本模式的 agent 上 deny 主鲸鱼娘的 memory_* 工具
 */

import fs from 'node:fs'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  ChatStore, defaultChatStoreDir, clipText,
} from './chat-store.js'
import { captureScreen } from './screen.js'

export const name = 'dsh-deepweb-chat'
export const CHAT_PRESET_ID = 'deepweb-chat'
export const MAIN_MEMORY_TOOLS = ['memory_remember', 'memory_recall', 'memory_list', 'memory_forget']

const DEFAULTS = {
  enabled: true,
  storeDir: '',
  maxPromptChars: 3200,
  promptOrder: 860,
  recentLimit: 8,
  ocrLang: 'zh-Hans-CN',
  python: '',
}

export function resolveConfig(hostConfig = {}) {
  const out = { ...DEFAULTS }
  if (typeof hostConfig?.enabled === 'boolean') out.enabled = hostConfig.enabled
  if (typeof hostConfig?.storeDir === 'string' && hostConfig.storeDir.trim()) out.storeDir = hostConfig.storeDir.trim()
  if (typeof hostConfig?.python === 'string' && hostConfig.python.trim()) out.python = hostConfig.python.trim()
  if (typeof hostConfig?.ocrLang === 'string' && hostConfig.ocrLang.trim()) out.ocrLang = hostConfig.ocrLang.trim()
  const num = (v, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Number(v))) : null)
  for (const [key, min, max] of [['maxPromptChars', 400, 20000], ['promptOrder', -1000, 20000], ['recentLimit', 0, 40]]) {
    const v = num(hostConfig?.[key], min, max)
    if (v !== null) out[key] = v
  }
  return out
}

function nowIso() {
  return new Date().toISOString()
}

function newFrameId() {
  return `fr-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

function fmtDate(iso) {
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }) } catch { return String(iso) }
}

export const BASE_INSTRUCTIONS = [
  '你是「聊天模式」里的独立聊天助手。这个模式有自己的专属记忆库（dsh-deepweb-chat / whale-chat-memory），与主鲸鱼娘的长期记忆完全隔离。',
  '',
  '工作规则：',
  '- 只使用当前模式可见的 chat_memory_* / chat_transcript_* 工具读写这份专属记忆；不要尝试读取或写入主记忆。',
  '- 需要读 DeepSeek 网页端或其他屏幕内容时，先让页面在屏幕上可见，再调用 screen_read 识别文字。',
  '- 滚动连续读取时，把 screen_read 返回的 transcript_id 带回下一次调用；原始识别文字会按行去重追加，作为摘要的证据。screen_read 只读当前可见像素，不滚页面、不点鼠标；需要下一页时让用户滚动页面再读。',
  '- 用 chat_memory_save 保存摘要时尽量带上 transcript_id。摘要只记录读到的事实和明确标注的推断；OCR 可能认错字，关键数字/代码块不确定时就说明不确定，不要编造。',
  '- 回复简洁、诚实，中文优先。',
].join('\n')

export function renderSystemPrompt(store, config) {
  return BASE_INSTRUCTIONS + '\n\n' + renderMemorySection(store, config)
}

export function renderMemorySection(store, config) {
  const recent = store.list({ limit: config.recentLimit }).entries
  const lines = [
    '## 聊天模式专属记忆（与主鲸鱼娘隔离）',
    '',
    '这里是聊天模式自己的小本本，只服务当前模式；它和主鲸鱼娘的长期记忆是两套独立存储。不要调用主记忆工具，也不要把这里的摘要写进主记忆。',
    '',
    '读屏流程：',
    '1. 让 DeepSeek 网页窗口在屏幕上可见（没被别的窗口挡住，也没最小化）。',
    '2. 调用 `screen_read`：可以用 `window_title` 指定浏览器窗口（比如 `Edge`），或者不传参数读整块屏幕。它只截当前可见画面并用本机 Windows OCR 识别，不会滚动页面。',
    '3. 连续读多屏：第一屏传 `title` 自动建一份原始转写，之后把返回的 `transcript_id` 带给下一次 `screen_read`；新一屏和上一屏重叠的行会自动去重。需要用户先滚动页面。也可以把多个 `frame_id` 用 `chat_transcript_append` 追加。',
    '4. 读完用 `chat_memory_save` 写摘要（带 `transcript_id`）。摘要里把“原文写的”和“推断”分开；OCR 可能认错字，关键数字、代码、公式拿不准就标出来。',
    '5. 需要回忆时用 `chat_memory_recall` / `chat_memory_get`，需要核对原文用 `chat_transcript_read`。',
    '',
  ]
  if (recent.length === 0) {
    lines.push('### 当前还没有摘要')
    lines.push('本模式专属记忆库是空的。')
  } else {
    lines.push(`### 最近摘要（显示 ${recent.length} / 共 ${store.stats().summaries} 条）`)
    for (const e of recent) {
      const tags = e.tags?.length ? ` #${e.tags.join(' #')}` : ''
      const tr = e.transcriptId ? ` · 原文 ${e.transcriptId}` : ''
      lines.push(`- **${e.title}**（${e.id} · ${fmtDate(e.updatedAt)}${tags}${tr}）`)
      lines.push(`  ${clipText(e.summary.replace(/\s+/g, ' '), 280)}`)
    }
    lines.push('')
    lines.push('需要完整摘要或按关键词搜索时调用 `chat_memory_get` / `chat_memory_recall`。')
  }
  let text = lines.join('\n')
  if (text.length > config.maxPromptChars) text = text.slice(0, config.maxPromptChars - 1) + '…'
  return text
}

/* ───────────────────────── 插件入口 ───────────────────────── */

export function apply(root, hostConfig = {}) {
  const config = resolveConfig(hostConfig)
  if (!config.enabled) return
  const storeDir = config.storeDir || defaultChatStoreDir()
  const store = new ChatStore({ dir: storeDir })

  // ── 提示词：只在本 preset scope 内注册；complete 让它成为本模式唯一的系统提示词，
  //    同时压掉所有全局插件（主记忆、语气层等）往 systemPrompt 塞的内容。 ──
  root.inject(['systemPrompt'], (ctx) => {
    try {
      ctx.effect(() => ctx.systemPrompt.section({
        name: 'deepweb-chat:persona-memory',
        order: -1000,
        complete: true,
        text: () => {
          try { return renderSystemPrompt(store, config) } catch (e) {
            return '## 聊天模式专属记忆\n\n记忆库这次没读出来（' + (e?.message ?? '未知错误') + '）。'
          }
        },
        interpolate: false,
      }), 'dsh-deepweb-chat: 聊天模式独立 persona + 专属记忆段')
    } catch (e) {
      warn('挂聊天模式提示词段失败：' + (e?.message ?? String(e)))
    }
  })

  // ── 工具 ──
  root.inject(['tools'], (ctx) => {
    const outputFor = (extra = {}) => ({
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'text'],
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          ...extra,
        },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    })
    const fail = (message) => ({ ok: false, text: String(message) })

    /* 1. 屏幕读取 + OCR */
    ctx.tools.register({
      name: 'screen_read',
      description: '用本机屏幕截图 + Windows OCR 读取当前屏幕上可见的文字（可限定窗口标题或屏幕区域 bbox）。只读可见像素，不碰网页 token/cookie/内部接口，不联网、不自动滚动。可传 title 或 transcript_id 把 OCR 文本按行去重追加到聊天模式专属原始转写。',
      parameters: {
        type: 'object',
        properties: {
          window_title: { type: 'string', description: '可选：窗口标题里包含这段文字（不区分大小写）的可见窗口。例如 Edge / Chrome / DeepSeek。不传且不传 bbox 时读取整块虚拟屏幕。' },
          bbox: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '可选：[left, top, right, bottom]，虚拟屏幕物理像素坐标。' },
          lang: { type: 'string', description: 'OCR 语言标签，默认 zh-Hans-CN。' },
          transcript_id: { type: 'string', description: '可选：把这一屏追加到已有原始转写（通常来自上一次 screen_read）。' },
          title: { type: 'string', description: '可选：没有 transcript_id 时，用它新建一份原始转写并自动追加这一屏。' },
        },
      },
      output: outputFor({
        frameId: { type: 'string' },
        transcriptId: { type: 'string' },
        addedLines: { type: 'number' },
        skippedLines: { type: 'number' },
        totalLines: { type: 'number' },
        screenshotPath: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
        bbox: { type: 'array', items: { type: 'number' } },
        windowTitle: { type: 'string' },
        engineLanguage: { type: 'string' },
      }),
      execute: async (args = {}, exec = {}) => {
        try {
          if (args.window_title && Array.isArray(args.bbox)) return fail('window_title 和 bbox 二选一，别同时传。')
          if (Array.isArray(args.bbox) && args.bbox.length !== 4) return fail('bbox 需要 4 个数字：[left, top, right, bottom]。')
          const frameId = newFrameId()
          const screenshotPath = join(store.shotDir, `${frameId}.png`)
          const r = await captureScreen({
            windowTitle: args.window_title || '',
            bbox: Array.isArray(args.bbox) ? args.bbox : null,
            lang: args.lang || config.ocrLang,
            outPath: screenshotPath,
            python: config.python,
            signal: exec?.signal || null,
          })
          if (!r.ok) return fail('屏幕识别失败：' + (r.error ?? '未知错误'))
          const text = String(r.text ?? '').trim()
          if (!text) {
            try { if (fs.existsSync(screenshotPath)) fs.rmSync(screenshotPath, { force: true }) } catch { /* ignore */ }
            return fail('截屏成功（' + r.width + '×' + r.height + '），但这个区域没有识别到文字。确认网页已显示文字且没有被其他窗口挡住后重试。')
          }
          const frame = {
            frameId,
            text,
            lines: r.lines ?? [],
            rawLines: r.raw_lines ?? [],
            bbox: r.bbox,
            width: r.width,
            height: r.height,
            windowTitle: r.window_title ?? null,
            requestedWindow: args.window_title ?? null,
            engine: r.engine,
            engineLanguage: r.engine_language,
            capturedAt: nowIso(),
            screenshotPath,
          }
          store.saveFrame(frame)

          let transcriptId = null
          let appended = null
          if (args.transcript_id || args.title) {
            let tid = args.transcript_id || null
            if (!tid) {
              const doc = store.createTranscript({ title: args.title || r.window_title || '网页对话' })
              tid = doc.id
            }
            appended = store.appendTranscript(tid, {
              text,
              frameId,
              meta: { width: r.width, height: r.height, windowTitle: r.window_title ?? null, capturedAt: frame.capturedAt },
            })
            if (appended.ok) transcriptId = tid
          }
          const meta = [
            `screen_read OK · frame ${frameId}`,
            `区域 ${r.width}×${r.height}${r.window_title ? ' · 窗口《' + r.window_title + '》' : ''}`,
            r.engine_language ? `OCR ${r.engine_language}` : '',
            appended?.ok ? `已追加到转写 ${transcriptId}：+${appended.added} 行，去重 ${appended.skipped} 行，共 ${appended.totalLines} 行` : '',
            appended && !appended.ok ? `追加转写失败：${appended.error}` : '',
          ].filter(Boolean)
          return {
            ok: true,
            frameId,
            ...(transcriptId ? { transcriptId } : {}),
            ...(appended?.ok ? { addedLines: appended.added, skippedLines: appended.skipped, totalLines: appended.totalLines } : {}),
            screenshotPath,
            width: r.width,
            height: r.height,
            bbox: r.bbox,
            windowTitle: r.window_title ?? '',
            engineLanguage: r.engine_language ?? '',
            text: meta.join('\n') + '\n──────── OCR 文本 ────────\n' + text,
          }
        } catch (e) {
          return fail('screen_read 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 2. 追加原始转写 */
    ctx.tools.register({
      name: 'chat_transcript_append',
      description: '把某个 screen_read 的 frame_id 对应文本（或手动 text）追加到聊天模式专属原始转写，按已有尾部与新帧头部的重叠行去重。传 transcript_id 连续追加；不传会新建一份。',
      parameters: {
        type: 'object',
        properties: {
          transcript_id: { type: 'string', description: '可选：已有原始转写 id。' },
          title: { type: 'string', description: '可选：新建原始转写时的标题。' },
          frame_id: { type: 'string', description: '可选：screen_read 返回的 frameId。' },
          text: { type: 'string', description: '可选：手动追加的文字（没有 frame_id 时用）。' },
        },
      },
      output: outputFor({
        transcriptId: { type: 'string' },
        addedLines: { type: 'number' },
        skippedLines: { type: 'number' },
        totalLines: { type: 'number' },
      }),
      execute: async (args = {}) => {
        try {
          let text = typeof args.text === 'string' ? args.text : ''
          let frame = null
          if (args.frame_id) {
            frame = store.getFrame(args.frame_id)
            if (!frame) return fail(`找不到 frame ${args.frame_id}。`)
            if (!text) text = frame.text
          }
          if (!String(text).trim()) return fail('缺少要追加的内容：传 frame_id 或 text。')
          let tid = args.transcript_id || null
          if (!tid) {
            const doc = store.createTranscript({ title: args.title || frame?.windowTitle || '网页对话' })
            tid = doc.id
          }
          const r = store.appendTranscript(tid, {
            text,
            frameId: args.frame_id || null,
            meta: frame ? { width: frame.width, height: frame.height, windowTitle: frame.windowTitle, capturedAt: frame.capturedAt } : {},
          })
          if (!r.ok) return fail(r.error || '追加失败。')
          return {
            ok: true, transcriptId: r.transcriptId, addedLines: r.added, skippedLines: r.skipped, totalLines: r.totalLines,
            text: `已追加到原始转写 ${r.transcriptId}（${r.title}）：新增 ${r.added} 行，去重 ${r.skipped} 行，共 ${r.totalLines} 行。`,
          }
        } catch (e) {
          return fail('chat_transcript_append 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 3. 分页读原始转写 */
    ctx.tools.register({
      name: 'chat_transcript_read',
      description: '分页读取聊天模式专属原始转写（OCR 证据原文），按行返回。长转写分批读，默认从第 0 行起读 120 行。',
      parameters: {
        type: 'object',
        properties: {
          transcript_id: { type: 'string', description: '原始转写 id（tr-...）。' },
          start: { type: 'number', description: '起始行号，0 开始，默认 0。' },
          limit: { type: 'number', description: '读取行数，默认 120，最多 400。' },
        },
        required: ['transcript_id'],
      },
      output: outputFor({
        transcriptId: { type: 'string' },
        title: { type: 'string' },
        start: { type: 'number' },
        end: { type: 'number' },
        totalLines: { type: 'number' },
      }),
      execute: async (args = {}) => {
        try {
          const doc = store.getTranscript(args.transcript_id)
          if (!doc) return fail(`找不到原始转写 ${args.transcript_id}。`)
          const start = Math.max(0, Math.floor(Number(args.start) || 0))
          const limit = Math.max(1, Math.min(400, Math.floor(Number(args.limit) || 120)))
          const r = store.transcriptToText(args.transcript_id, { start, end: start + limit })
          return {
            ok: true, transcriptId: r.id, title: r.title, start: r.start, end: r.end, totalLines: r.totalLines,
            text: `原始转写 ${r.id}《${r.title}》 行 ${r.start + 1}-${r.end} / 共 ${r.totalLines} 行\n────────\n${r.text}`,
          }
        } catch (e) {
          return fail('chat_transcript_read 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 4. 保存摘要 */
    ctx.tools.register({
      name: 'chat_memory_save',
      description: '把一份总结保存到聊天模式专属记忆库（$DSH_HOME/whale-chat-memory/store.json），不会触碰主鲸鱼娘记忆。建议带 transcript_id 指向原始 OCR 转写方便核对；带 id 则更新已有摘要。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '会话/摘要标题。' },
          summary: { type: 'string', description: '完整摘要。区分原文事实和推断。' },
          key_points: { type: 'array', items: { type: 'string' }, description: '可选：要点列表。' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选：标签。' },
          transcript_id: { type: 'string', description: '可选：对应的原始转写 id。' },
          id: { type: 'string', description: '可选：更新已有摘要时传它的 id（cm-...）。' },
        },
        required: ['title', 'summary'],
      },
      output: outputFor({
        id: { type: 'string' },
        action: { type: 'string' },
        total: { type: 'number' },
      }),
      execute: async (args = {}) => {
        try {
          const r = store.saveSummary({
            title: args.title, summary: args.summary, keyPoints: args.key_points,
            tags: args.tags, transcriptId: args.transcript_id || null, id: args.id || null,
          })
          if (!r.ok) return fail(r.error || '保存失败。')
          const verb = r.action === 'created' ? '已保存到聊天模式专属记忆' : '已更新聊天模式专属记忆'
          return {
            ok: true, id: r.entry.id, action: r.action, total: r.total,
            text: `${verb}（${r.entry.id}）：${r.entry.title}\n当前共 ${r.total} 条摘要。存储：${store.dir}`,
          }
        } catch (e) {
          return fail('chat_memory_save 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 5. 搜索摘要 */
    ctx.tools.register({
      name: 'chat_memory_recall',
      description: '在聊天模式专属记忆库里按关键词、标签搜索摘要。不会查主鲸鱼娘的记忆库。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '关键词或问题；空字符串表示按最近更新时间列出。' },
          tags: { type: 'array', items: { type: 'string' }, description: '可选：要求同时包含这些标签。' },
          limit: { type: 'number', description: '返回条数，默认 6，最多 50。' },
        },
      },
      output: outputFor({ count: { type: 'number' } }),
      execute: async (args = {}) => {
        try {
          const r = store.recall(args.query || '', { limit: args.limit, tags: args.tags || [] })
          if (r.entries.length === 0) {
            return { ok: true, count: 0, text: '聊天模式专属记忆里没有匹配的摘要。' }
          }
          const blocks = r.entries.map((e, i) => {
            const tags = e.tags?.length ? ` #${e.tags.join(' #')}` : ''
            const tr = e.transcriptId ? ` · 原文 ${e.transcriptId}` : ''
            const points = e.keyPoints?.length ? '\n要点：\n' + e.keyPoints.map(p => '  - ' + p).join('\n') : ''
            return `${i + 1}. **${e.title}**（${e.id} · ${fmtDate(e.updatedAt)}${tags}${tr}）\n${clipText(e.summary, 1200)}${points}`
          })
          return { ok: true, count: r.entries.length, text: `聊天模式专属记忆命中 ${r.total} 条，显示 ${r.entries.length} 条：\n\n${blocks.join('\n\n')}` }
        } catch (e) {
          return fail('chat_memory_recall 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 6. 列出摘要 */
    ctx.tools.register({
      name: 'chat_memory_list',
      description: '列出聊天模式专属记忆库里的摘要（按更新时间倒序），不含主鲸鱼娘记忆。',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'number', description: '返回条数，默认 20。' },
          offset: { type: 'number', description: '跳过条数，默认 0。' },
        },
      },
      output: outputFor({ count: { type: 'number' }, total: { type: 'number' } }),
      execute: async (args = {}) => {
        try {
          const r = store.list({ limit: args.limit, offset: args.offset })
          if (r.entries.length === 0) return { ok: true, count: 0, total: r.total, text: r.total === 0 ? '聊天模式专属记忆库目前是空的。' : '这一页没有摘要了。' }
          const lines = r.entries.map(e => {
            const tags = e.tags?.length ? ` #${e.tags.join(' #')}` : ''
            const tr = e.transcriptId ? ` · 原文 ${e.transcriptId}` : ''
            return `- ${e.id} · **${e.title}** · ${fmtDate(e.updatedAt)}${tags}${tr}\n  ${clipText(e.summary.replace(/\s+/g, ' '), 180)}`
          })
          return { ok: true, count: r.entries.length, total: r.total, text: `聊天模式专属摘要（共 ${r.total} 条，显示 ${r.entries.length} 条）：\n${lines.join('\n')}` }
        } catch (e) {
          return fail('chat_memory_list 异常：' + (e?.message ?? String(e)))
        }
      },
    })

    /* 7. 读取单条摘要 */
    ctx.tools.register({
      name: 'chat_memory_get',
      description: '按 id 读取聊天模式专属记忆库里的一条完整摘要、要点、标签及关联的原始转写 id。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: '摘要 id（cm-...）。' } },
        required: ['id'],
      },
      output: outputFor({ id: { type: 'string' } }),
      execute: async (args = {}) => {
        try {
          const e = store.get(args.id)
          if (!e) return fail(`聊天模式专属记忆里找不到摘要 ${args.id}。`)
          const parts = [
            `**${e.title}**（${e.id}）`,
            `创建 ${fmtDate(e.createdAt)} · 更新 ${fmtDate(e.updatedAt)}`,
            e.tags?.length ? `标签：${e.tags.join('、')}` : '',
            e.transcriptId ? `原始转写：${e.transcriptId}（用 chat_transcript_read 分页读原文）` : '原始转写：无',
            '',
            '摘要：',
            e.summary,
          ].filter(Boolean)
          if (e.keyPoints?.length) parts.push('', '要点：', ...e.keyPoints.map(p => '- ' + p))
          return { ok: true, id: e.id, text: parts.join('\n') }
        } catch (err) {
          return fail('chat_memory_get 异常：' + (err?.message ?? String(err)))
        }
      },
    })

    /* 8. 删除摘要 */
    ctx.tools.register({
      name: 'chat_memory_forget',
      description: '删除聊天模式专属记忆库里的一条摘要；可选同时删除其原始转写（没有其他摘要引用时）。不会碰主鲸鱼娘记忆。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要删除的摘要 id（cm-...）。' },
          drop_transcript: { type: 'boolean', description: '可选：true 时同时删除未被其他摘要引用的原始转写。默认 false。' },
        },
        required: ['id'],
      },
      output: outputFor({ id: { type: 'string' }, droppedTranscript: { type: 'boolean' } }),
      execute: async (args = {}) => {
        try {
          const r = store.forget(args.id, { dropTranscript: Boolean(args.drop_transcript) })
          if (!r.ok) return fail(r.error || '删除失败。')
          return {
            ok: true, id: args.id, droppedTranscript: r.droppedTranscript,
            text: `已从聊天模式专属记忆删除摘要 ${args.id}《${r.removed.title}》。${r.droppedTranscript ? '原始转写也已删除。' : ''}`,
          }
        } catch (e) {
          return fail('chat_memory_forget 异常：' + (e?.message ?? String(e)))
        }
      },
    })
  })

  // ── 额外隔离保险：本模式 agent 上看不到主鲸鱼娘的 memory_* 工具 ──
  const guardDisposers = new Map()
  const releaseGuard = (agent) => {
    const dispose = guardDisposers.get(agent)
    if (!dispose) return
    guardDisposers.delete(agent)
    try { dispose() } catch { /* ignore */ }
  }
  root.on('agent/created', ({ agent }) => {
    try {
      const registry = root.get('agentPresets')
      const preset = registry?.composedPreset?.(agent.ctx) ?? registry?.presetForSession?.(agent.session) ?? null
      // 这个插件本身应只在聊天模式里挂载；如果被误挂到其它模式，就不要乱限制人家的工具。
      if (registry && preset && preset !== CHAT_PRESET_ID) return
      if (!agent?.ctx?.tools?.restrict) return
      const dispose = agent.ctx.tools.restrict({ deny: MAIN_MEMORY_TOOLS })
      guardDisposers.set(agent, typeof dispose === 'function' ? dispose : () => {})
    } catch (e) {
      warn('聊天模式隐藏主记忆工具失败：' + (e?.message ?? String(e)))
    }
  })
  root.on('agent/disposed', ({ agent }) => releaseGuard(agent))
  root.effect(() => () => {
    for (const agent of [...guardDisposers.keys()]) releaseGuard(agent)
  })
}

function warn(msg) {
  try { process.stderr.write(`[deepweb-chat] ${msg}\n`) } catch { /* ignore */ }
}
