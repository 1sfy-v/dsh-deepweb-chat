import test from 'node:test'
import assert from 'node:assert/strict'
import { redactSensitiveText, describeRedactions } from '../lib/privacy.js'

test('redacts common credentials, identifiers and private messages', () => {
  const samples = [
    ['联系我 13800138000 或 friend@example.com', ['13800138000', 'friend@example.com']],
    ['身份证 11010519991231001X 请核对', ['11010519991231001X']],
    ['api key: sk-abcdefghijklmnopqrstuvwxyz123456', ['sk-abcdefghijklmnopqrstuvwxyz123456']],
    ['Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345', ['abcdefghijklmnopqrstuvwxyz012345']],
    ['JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', ['eyJhbGciOiJIUzI1NiJ9']],
    ['数据库密码: MySecretPass!2026', ['MySecretPass!2026']],
    ['验证码：847291，十分钟内有效', ['847291']],
    ['password = hunter2hunter2', ['hunter2hunter2']],
    ['https://alice:correcthorse@example.com/path', ['correcthorse']],
    ['-----BEGIN OPENSSH PRIVATE KEY-----\nabcdefghijklmnop\n-----END OPENSSH PRIVATE KEY-----', ['abcdefghijklmnop']],
  ]
  for (const [input, secrets] of samples) {
    const r = redactSensitiveText(input, { strict: true })
    assert.ok(r.count > 0, `expected redaction for ${input}`)
    for (const s of secrets) assert.equal(r.text.includes(s), false, `secret leaked: ${s}`)
    assert.match(r.text, /已屏蔽/)
  }
})

test('keeps ordinary technical conversation intact', () => {
  const text = '用户：量子纠缠能传递信息吗？\n助手：测量会让叠加态坍缩，但可以用来做量子密钥分发。'
  const r = redactSensitiveText(text, { strict: true })
  assert.equal(r.text, text)
  assert.equal(r.count, 0)
})

test('custom sensitive words are masked and described without revealing values', () => {
  const r = redactSensitiveText('项目代号“蓝鲸计划”的代号只应内部可见。', { strict: true, customWords: ['蓝鲸计划', '内部代号'] })
  assert.equal(r.text.includes('蓝鲸计划'), false)
  assert.equal(r.count, 1)
  const d = describeRedactions(r.redactions)
  assert.match(d, /自定义敏感词×1/)
  assert.equal(d.includes('蓝鲸计划'), false)
})
