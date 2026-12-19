/**
 * Local privacy gate for dsh-deepweb-chat.
 *
 * All redaction happens on the host, before OCR text is returned to the model,
 * appended to a transcript, saved as a frame, or written as a summary.
 *
 * This is defence-in-depth, not a promise to recognise every secret. The hard
 * boundary is the capture policy: only visible browser windows on the allowlist
 * are read, and screenshots are not persisted by default.
 */

export const DEFAULT_ALLOWED_PROCESSES = [
  'msedge.exe', 'chrome.exe', 'firefox.exe', 'brave.exe', 'chromium.exe',
]

export const DEFAULT_SENSITIVE_WORDS = []

const RULES = [
  {
    name: '私钥',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    repl: '[已屏蔽:私钥]',
  },
  {
    name: 'JWT',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    repl: '[已屏蔽:JWT]',
  },
  {
    name: 'Bearer令牌',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
    repl: 'Bearer [已屏蔽:令牌]',
  },
  {
    name: 'API密钥',
    re: /\b(?:sk-(?:proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
    repl: '[已屏蔽:API密钥]',
  },
  {
    name: 'URL凭证',
    re: /\b(?:https?|wss?|ftp):\/\/[^\s/@:]+:[^\s/@]+@[^\s]+/gi,
    repl: '[已屏蔽:URL凭证]',
  },
  {
    name: '邮箱',
    re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    repl: '[已屏蔽:邮箱]',
  },
  {
    name: '身份证号',
    re: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/g,
    repl: '[已屏蔽:身份证号]',
  },
  {
    name: '手机号',
    re: /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d[-\s]?\d{4}[-\s]?\d{4}(?!\d)/g,
    repl: '[已屏蔽:手机号]',
  },
  {
    name: '长数字串',
    re: /(?<![A-Za-z0-9])\d{12,}(?![A-Za-z0-9])/g,
    repl: '[已屏蔽:长数字串]',
  },
  {
    name: '凭证字段',
    re: /\b(password|passwd|pwd|passcode|secret|client[_-]?secret|api[_-]?key|access[_-]?key|refresh[_-]?token|access[_-]?token|auth[_-]?token|cvv|cvc|ssn|recovery[_-]?code|seed[_-]?phrase)\b(\s*[:：=]\s*|\s+)([^\s，。；;,.!?！？]+)/gi,
    repl: (_m, k) => `${k}: [已屏蔽:凭证]`,
  },
  {
    name: '中文凭证字段',
    re: /(密码|口令|验证码|校验码|动态码|支付密码|登录密码|银行卡号?|信用卡号?|身份证号?|护照号?|私钥|助记词)(\s*[:：=是为]?\s*)([A-Za-z0-9!@#$%^&*._-]{4,})/g,
    repl: (_m, k) => `${k}: [已屏蔽:凭证]`,
  },
]

// Any line containing these high-risk labels is withheld as a whole. This is
// deliberately conservative: a security discussion that prints such a label
// will be masked too.
const SENSITIVE_LINE = /(?:密码|口令|验证码|校验码|动态码|支付密码|登录密码|银行卡|信用卡|身份证|护照号?|私钥|助记词|恢复码|recovery\s*code|seed\s*phrase|password|passwd|passcode|api[\s_-]?key|access[\s_-]?token|refresh[\s_-]?token|client[\s_-]?secret|bearer\s+\S|cvv|cvc|credit\s*card)/i

function tally(map, name, n = 1) {
  map.set(name, (map.get(name) ?? 0) + n)
}

/**
 * Redact one string. Returns the redacted text and a count table; original
 * secret values are never included in the result.
 */
export function redactSensitiveText(input, options = {}) {
  const strict = options.strict !== false
  const customWords = Array.isArray(options.customWords)
    ? options.customWords.map(x => String(x ?? '').trim()).filter(Boolean)
    : []
  const counts = new Map()
  let text = String(input ?? '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')

  // Custom sensitive words from the local profile.
  for (const word of customWords) {
    if (!text.includes(word)) continue
    const parts = text.split(word)
    tally(counts, '自定义敏感词', parts.length - 1)
    text = parts.join('[已屏蔽:自定义敏感词]')
  }

  if (strict) {
    text = text.split('\n').map(line => {
      if (line.trim() && SENSITIVE_LINE.test(line)) {
        tally(counts, '疑似敏感整行')
        return '[已屏蔽:疑似敏感信息]'
      }
      return line
    }).join('\n')
  }

  for (const rule of RULES) {
    let n = 0
    text = text.replace(rule.re, (...args) => {
      n++
      return typeof rule.repl === 'function' ? rule.repl(...args) : rule.repl
    })
    if (n) tally(counts, rule.name, n)
  }
  const redactions = Object.fromEntries(counts.entries())
  return { text, redactions, count: [...counts.values()].reduce((a, b) => a + b, 0) }
}

export function redactLines(lines, options = {}) {
  return redactSensitiveText(lines.join('\n'), options)
}

export function describeRedactions(redactions) {
  const entries = Object.entries(redactions || {})
  if (!entries.length) return ''
  return entries.map(([k, v]) => `${k}×${v}`).join('、')
}
