/**
 * 聊天模式专属记忆库。
 *
 * 目录（默认 $DSH_HOME/whale-chat-memory）：
 *   store.json         摘要库（这个文件才是「聊天模式的记忆」）
 *   raw/<id>.json      原始转写（OCR 证据，按行去重追加）
 *   frames/<id>.json   单次屏幕识别的原始帧
 *   screenshots/<id>.png 单次截屏
 *
 * 和主鲸鱼娘的 $DSH_HOME/whale-memory/store.json 完全分开，互不读写。
 */

import fs from 'node:fs'
import { dirname, join, resolve, relative, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

export function resolveDshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function defaultChatStoreDir() {
  return join(resolveDshHome(), 'whale-chat-memory')
}

function nowIso() {
  return new Date().toISOString()
}

function randomId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
}

function clip(s, max = 240) {
  const text = String(s ?? '')
  if (text.length <= max) return text
  return text.slice(0, Math.max(1, max - 1)) + '…'
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

function atomicWriteText(file, text) {
  ensureDir(dirname(file))
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function isSafeId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,80}$/i.test(id)
}

/** 清理 OCR 文本：统一换行、压缩行内空白、去掉空行。 */
export function normalizeOcrText(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
}

/**
 * 把新一屏 OCR 的行按重叠去重后追加：
 *   1) 先吃掉「已有转写尾部 = 新帧头部」的最长重叠（滚动场景）；
 *   2) 再把已有转写里出现过的行（比如每屏都有的顶栏、侧栏、页脚）跳过。
 * 这样同一屏重读或滚回原位不会把相同行重复塞进摘要证据里。
 */
export function mergeTranscriptLines(existingLines, incomingText, maxOverlap = 160) {
  const existing = Array.isArray(existingLines) ? [...existingLines] : []
  const incoming = normalizeOcrText(incomingText)
  if (incoming.length === 0) return { lines: existing, added: 0, skipped: 0, overlap: 0 }

  const max = Math.min(existing.length, incoming.length, maxOverlap)
  let overlap = 0
  for (let k = max; k > 0; k--) {
    let same = true
    const base = existing.length - k
    for (let j = 0; j < k; j++) {
      if (existing[base + j] !== incoming[j]) { same = false; break }
    }
    if (same) { overlap = k; break }
  }

  const seen = new Set(existing)
  let added = 0
  for (const line of incoming.slice(overlap)) {
    if (seen.has(line)) continue
    seen.add(line)
    existing.push(line)
    added++
  }
  return { lines: existing, added, skipped: incoming.length - added, overlap }
}

function queryTokens(query) {
  const norm = String(query ?? '').normalize('NFKC').toLowerCase()
  const tokens = new Set()
  for (const m of norm.matchAll(/[a-z0-9_]+/g)) {
    if (m[0].length >= 2) tokens.add(m[0])
  }
  const cjkRuns = norm.match(/[\u3400-\u9fff]+/g) ?? []
  for (const run of cjkRuns) {
    if (run.length === 1) tokens.add(run)
    else for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2))
  }
  return [...tokens]
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let from = 0
  while (true) {
    const at = haystack.indexOf(needle, from)
    if (at === -1) break
    count++
    from = at + needle.length
  }
  return count
}

export class ChatStore {
  constructor({ dir = defaultChatStoreDir() } = {}) {
    const resolvedDir = resolve(dir)
    const mainDir = resolve(join(resolveDshHome(), 'whale-memory'))
    const rel = relative(mainDir, resolvedDir)
    if (rel === '' || (rel !== '..' && !rel.startsWith('..' + '\\') && !rel.startsWith('../') && !isAbsolute(rel))) {
      throw new Error('dsh-deepweb-chat 的独立记忆目录不能指向主记忆目录 whale-memory。')
    }
    if (resolvedDir === resolve(resolveDshHome())) {
      throw new Error('dsh-deepweb-chat 需要独立子目录，请勿直接使用 $DSH_HOME 根目录。')
    }
    this.dir = resolvedDir
    this.file = join(resolvedDir, 'store.json')
    this.rawDir = join(resolvedDir, 'raw')
    this.frameDir = join(resolvedDir, 'frames')
    this.shotDir = join(resolvedDir, 'screenshots')
    for (const d of [this.dir, this.rawDir, this.frameDir, this.shotDir]) ensureDir(d)
    this.state = this.#load()
  }

  #load() {
    const fallback = { kind: 'dsh-deepweb-chat-store', version: 2, createdAt: nowIso(), updatedAt: nowIso(), summaries: [] }
    if (!fs.existsSync(this.file)) return fallback
    let data
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
    } catch (e) {
      throw new Error(`独立记忆文件损坏，已停止加载以免覆盖：${e?.message ?? e}`)
    }
    const legacyV1 = data && data.version === 1 && Array.isArray(data.summaries) && data.kind === undefined
    if (!data || typeof data !== 'object' || !Array.isArray(data.summaries) || (data.kind !== 'dsh-deepweb-chat-store' && !legacyV1)) {
      throw new Error('store.json 不属于 dsh-deepweb-chat 独立记忆库，已停止加载以免串写其他插件的记忆。')
    }
    return {
      kind: 'dsh-deepweb-chat-store',
      version: 2,
      createdAt: typeof data.createdAt === 'string' ? data.createdAt : fallback.createdAt,
      updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : fallback.updatedAt,
      summaries: data.summaries.filter(x => x && typeof x === 'object' && typeof x.id === 'string'),
    }
  }

  #save() {
    this.state.updatedAt = nowIso()
    atomicWriteText(this.file, JSON.stringify(this.state, null, 2))
  }

  stats() {
    return {
      dir: this.dir,
      summaries: this.state.summaries.length,
      transcripts: fs.readdirSync(this.rawDir).filter(x => x.endsWith('.json')).length,
      updatedAt: this.state.updatedAt,
    }
  }

  saveSummary(input = {}) {
    const title = String(input.title ?? '').trim().slice(0, 300)
    const summary = String(input.summary ?? '').trim()
    if (!title) return { ok: false, error: 'title 必填，写一个能认出来的会话标题。' }
    if (!summary) return { ok: false, error: 'summary 必填，先写摘要再入库。' }
    if (summary.length > 200_000) return { ok: false, error: 'summary 太长了（超过 200000 字），分条保存吧。' }
    const transcriptId = input.transcriptId || input.transcript_id || null
    if (transcriptId && !this.getTranscript(transcriptId)) {
      return { ok: false, error: `找不到原始转写 ${transcriptId}，先 screen_read 或 chat_transcript_append。` }
    }
    const keyPoints = (Array.isArray(input.keyPoints) ? input.keyPoints : Array.isArray(input.key_points) ? input.key_points : [])
      .map(x => String(x ?? '').trim()).filter(Boolean).slice(0, 40)
    const tags = [...new Set((Array.isArray(input.tags) ? input.tags : [])
      .map(x => String(x ?? '').trim().replace(/^#/, '')).filter(Boolean))].slice(0, 30)
    const id = input.id ? String(input.id) : null
    const stamp = nowIso()

    if (id) {
      const existing = this.state.summaries.find(x => x.id === id)
      if (!existing) return { ok: false, error: `找不到摘要 ${id}。` }
      existing.title = title
      existing.summary = summary
      existing.keyPoints = keyPoints
      existing.tags = tags
      if (transcriptId !== null) existing.transcriptId = transcriptId
      existing.updatedAt = stamp
      this.#save()
      return { ok: true, action: 'updated', entry: existing, total: this.state.summaries.length }
    }

    const entry = {
      id: randomId('cm'),
      title,
      summary,
      keyPoints,
      tags,
      transcriptId,
      createdAt: stamp,
      updatedAt: stamp,
    }
    this.state.summaries.push(entry)
    this.#save()
    return { ok: true, action: 'created', entry, total: this.state.summaries.length }
  }

  list({ limit = 20, offset = 0 } = {}) {
    const lim = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Number(limit) : 20))
    const off = Math.max(0, Number.isFinite(Number(offset)) ? Number(offset) : 0)
    const sorted = [...this.state.summaries].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
    return {
      total: sorted.length,
      offset: off,
      entries: sorted.slice(off, off + lim).map(e => ({
        id: e.id, title: e.title, summary: clip(e.summary, 220), tags: e.tags ?? [],
        transcriptId: e.transcriptId ?? null, createdAt: e.createdAt, updatedAt: e.updatedAt,
      })),
    }
  }

  recall(query = '', { limit = 6, tags = [] } = {}) {
    const lim = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Number(limit) : 6))
    const wantedTags = (Array.isArray(tags) ? tags : []).map(x => String(x).toLowerCase().replace(/^#/, ''))
    const q = String(query ?? '').trim().toLowerCase()
    const tokens = queryTokens(q)
    let rows = this.state.summaries
    if (wantedTags.length) {
      rows = rows.filter(e => {
        const own = new Set((e.tags ?? []).map(x => String(x).toLowerCase()))
        return wantedTags.every(t => own.has(t))
      })
    }
    let scored
    if (!q) {
      scored = rows.map(e => ({ entry: e, score: 0 }))
    } else {
      scored = []
      for (const e of rows) {
        const title = String(e.title ?? '').toLowerCase()
        const tagsStr = (e.tags ?? []).join(' ').toLowerCase()
        const body = [e.summary, ...(e.keyPoints ?? [])].join('\n').toLowerCase()
        const all = `${title}\n${tagsStr}\n${body}`
        let score = 0
        if (q.length >= 2 && all.includes(q)) score += 8
        for (const t of tokens) {
          score += countOccurrences(title, t) * 4
          score += countOccurrences(tagsStr, t) * 2
          score += countOccurrences(body, t)
        }
        if (score > 0) scored.push({ entry: e, score })
      }
    }
    scored.sort((a, b) => b.score - a.score || String(b.entry.updatedAt).localeCompare(String(a.entry.updatedAt)))
    return {
      total: scored.length,
      entries: scored.slice(0, lim).map(({ entry, score }) => ({ ...entry, ...(q ? { score } : {}) })),
    }
  }

  get(id, { includeTranscript = false } = {}) {
    const e = this.state.summaries.find(x => x.id === id)
    if (!e) return null
    if (!includeTranscript) return { ...e }
    return { ...e, transcript: e.transcriptId ? this.getTranscript(e.transcriptId) : null }
  }

  forget(id, { dropTranscript = false } = {}) {
    const i = this.state.summaries.findIndex(x => x.id === id)
    if (i === -1) return { ok: false, error: `找不到摘要 ${id}。` }
    const [removed] = this.state.summaries.splice(i, 1)
    let dropped = false
    if (dropTranscript && removed.transcriptId) {
      const stillUsed = this.state.summaries.some(x => x.transcriptId === removed.transcriptId)
      if (!stillUsed) dropped = this.deleteTranscript(removed.transcriptId)
    }
    this.#save()
    return { ok: true, removed, droppedTranscript: dropped }
  }

  transcriptPath(id) {
    if (!isSafeId(id)) return null
    return join(this.rawDir, `${id}.json`)
  }

  createTranscript({ title = '' } = {}) {
    const stamp = nowIso()
    const doc = {
      version: 1,
      id: randomId('tr'),
      title: String(title || '未命名网页对话').trim().slice(0, 200),
      createdAt: stamp,
      updatedAt: stamp,
      lines: [],
      frames: [],
    }
    atomicWriteText(this.transcriptPath(doc.id), JSON.stringify(doc, null, 2))
    return doc
  }

  getTranscript(id) {
    const p = this.transcriptPath(id)
    if (!p) return null
    const doc = readJson(p, null)
    return doc && Array.isArray(doc.lines) ? doc : null
  }

  appendTranscript(id, { text = '', frameId = null, meta = {} } = {}) {
    let doc = id ? this.getTranscript(id) : null
    if (!doc) return { ok: false, error: id ? `找不到原始转写 ${id}。` : '缺少 transcript_id。' }
    const merged = mergeTranscriptLines(doc.lines, text)
    doc.lines = merged.lines
    doc.updatedAt = nowIso()
    doc.frames.push({
      frameId,
      added: merged.added,
      skipped: merged.skipped,
      overlap: merged.overlap,
      width: meta.width ?? null,
      height: meta.height ?? null,
      windowTitle: meta.windowTitle ?? meta.window_title ?? null,
      capturedAt: meta.capturedAt ?? meta.captured_at ?? nowIso(),
    })
    if (doc.frames.length > 500) doc.frames = doc.frames.slice(-500)
    atomicWriteText(this.transcriptPath(doc.id), JSON.stringify(doc, null, 2))
    return {
      ok: true, transcriptId: doc.id, title: doc.title,
      added: merged.added, skipped: merged.skipped, overlap: merged.overlap,
      totalLines: doc.lines.length, updatedAt: doc.updatedAt,
    }
  }

  deleteTranscript(id) {
    const p = this.transcriptPath(id)
    if (!p || !fs.existsSync(p)) return false
    const doc = readJson(p, null)
    fs.rmSync(p, { force: true })
    // 同时回收这份转写引用过的单帧记录与（若启用过）截屏文件。
    if (doc && Array.isArray(doc.frames)) {
      const frameIds = [...new Set(doc.frames.map(f => f && f.frameId).filter(Boolean))]
      const others = fs.readdirSync(this.rawDir).filter(f => f.endsWith('.json'))
      const referencedElsewhere = new Set()
      for (const f of others) {
        const other = readJson(join(this.rawDir, f), null)
        for (const fr of other?.frames ?? []) if (fr?.frameId) referencedElsewhere.add(fr.frameId)
      }
      for (const fid of frameIds) {
        if (referencedElsewhere.has(fid)) continue
        const fp = join(this.frameDir, `${fid}.json`)
        const frame = readJson(fp, null)
        if (frame?.screenshotPath) {
          try {
            const shotRoot = resolve(this.shotDir)
            const shot = resolve(String(frame.screenshotPath))
            const relShot = relative(shotRoot, shot)
            if (relShot && !relShot.startsWith('..') && !isAbsolute(relShot)) fs.rmSync(shot, { force: true })
          } catch { /* ignore */ }
        }
        try { fs.rmSync(fp, { force: true }) } catch { /* ignore */ }
      }
    }
    return true
  }

  transcriptToText(id, { start = 0, end = null } = {}) {
    const doc = this.getTranscript(id)
    if (!doc) return null
    const a = Math.max(0, Number.isFinite(Number(start)) ? Number(start) : 0)
    const b = end === null || end === undefined || !Number.isFinite(Number(end)) ? doc.lines.length : Math.max(a, Number(end))
    return {
      id: doc.id, title: doc.title, createdAt: doc.createdAt, updatedAt: doc.updatedAt,
      totalLines: doc.lines.length, start: a, end: Math.min(b, doc.lines.length),
      text: doc.lines.slice(a, Math.min(b, doc.lines.length)).join('\n'),
    }
  }

  saveFrame(frame) {
    const p = join(this.frameDir, `${frame.frameId}.json`)
    atomicWriteText(p, JSON.stringify(frame, null, 2))
    return p
  }

  getFrame(frameId) {
    if (!isSafeId(frameId)) return null
    return readJson(join(this.frameDir, `${frameId}.json`), null)
  }
}

export { clip as clipText }
