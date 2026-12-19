/**
 * Node wrapper around python/screen_ocr.py (local screenshot + Windows OCR).
 */

import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PACKAGE_ROOT = resolve(HERE, '..')

export function pythonScriptPath() {
  return join(PACKAGE_ROOT, 'python', 'screen_ocr.py')
}

function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').trim()
  if (!text) return null
  try { return JSON.parse(text) } catch { /* continue */ }
  const lines = text.split(/\r?\n/).map(x => x.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const obj = JSON.parse(lines[i])
      if (obj && typeof obj === 'object') return obj
    } catch { /* continue */ }
  }
  return null
}

function runPython({ python = '', args = [], timeoutMs = 60_000, signal = null, env = process.env } = {}) {
  const exe = python || env.DEEPWEB_CHAT_PYTHON || 'python'
  return new Promise((resolveRun) => {
    let child
    let stdout = ''
    let stderr = ''
    let done = false
    let timedOut = false
    let timer = null
    const finish = (result) => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolveRun(result)
    }
    try {
      child = spawn(exe, args, {
        windowsHide: true,
        env: { ...env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) {
      finish({ ok: false, code: 'SPAWN_FAILED', error: `启动 Python 失败：${e?.message ?? e}` })
      return
    }
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk; if (stdout.length > 16_000_000) child.kill() })
    child.stderr.on('data', chunk => { stderr += chunk; if (stderr.length > 200_000) stderr = stderr.slice(-200_000) })
    child.on('error', (e) => {
      finish({ ok: false, code: 'PYTHON_NOT_FOUND', error: `启动 Python 失败（${exe}）：${e?.message ?? e}` })
    })
    child.on('close', (code) => {
      const parsed = parseJsonOutput(stdout)
      if (parsed && typeof parsed === 'object') {
        if (parsed.ok === false && code !== 0) finish({ ...parsed, ok: false })
        else finish({ ...parsed, ok: parsed.ok !== false })
        return
      }
      finish({
        ok: false,
        code: timedOut ? 'OCR_TIMEOUT' : 'OCR_PROCESS_FAILED',
        error: `屏幕识别脚本异常退出（code=${code}）。${stderr.trim().slice(0, 1200) || stdout.trim().slice(0, 1200) || '没有输出'}`,
      })
    })
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        try { child.kill() } catch { /* ignore */ }
      }, timeoutMs)
      timer.unref?.()
    }
    if (signal) {
      if (signal.aborted) { try { child.kill() } catch { /* ignore */ } }
      else signal.addEventListener('abort', () => { try { child.kill() } catch { /* ignore */ } }, { once: true })
    }
  })
}

export async function captureScreen({
  windowTitle = '', bbox = null, lang = 'zh-Hans-CN', outPath = '', allowedProcesses = [], python = '', timeoutMs = 60_000, signal = null, env = process.env,
} = {}) {
  const script = pythonScriptPath()
  if (!fs.existsSync(script)) {
    return { ok: false, code: 'OCR_SCRIPT_MISSING', error: `找不到 OCR 脚本：${script}` }
  }
  const args = [script, 'capture', '--json', '--lang', String(lang || 'zh-Hans-CN')]
  if (windowTitle) args.push('--window', String(windowTitle))
  if (Array.isArray(bbox) && bbox.length === 4) args.push('--bbox', bbox.join(','))
  if (Array.isArray(allowedProcesses) && allowedProcesses.length) args.push('--allow-processes', allowedProcesses.join(','))
  if (outPath) args.push('--out', outPath)
  return await runPython({ python, args, timeoutMs, signal, env })
}

export async function ocrImage({ imagePath, lang = 'zh-Hans-CN', python = '', timeoutMs = 60_000, env = process.env } = {}) {
  const args = [pythonScriptPath(), 'ocr-image', '--json', '--image', String(imagePath), '--lang', String(lang || 'zh-Hans-CN')]
  return await runPython({ python, args, timeoutMs, env })
}

export async function listVisibleWindows({ python = '', timeoutMs = 15_000, env = process.env } = {}) {
  return await runPython({ python, args: [pythonScriptPath(), 'windows', '--json'], timeoutMs, env })
}
