import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolveMode, REPLAY_LABEL } from '../src/mode.js'

test('没填 Key 或安全密钥时走回放，并且不把密钥带出去', () => {
  for (const config of [
    undefined,
    {},
    { key: '', securityJsCode: '' },
    { key: '   ', securityJsCode: '' },
    { key: 'only-key', securityJsCode: '' },
    { key: '', securityJsCode: 'only-secret' }
  ]) {
    const mode = resolveMode(config)
    assert.equal(mode.mode, 'replay')
    assert.equal(mode.key, undefined)
    assert.equal(mode.securityJsCode, undefined)
  }
  assert.equal(REPLAY_LABEL, '回放，未连高德')
})

test('两个都填了才是在线模式', () => {
  const mode = resolveMode({ key: 'demo-key', securityJsCode: 'demo-secret' })
  assert.equal(mode.mode, 'live')
  assert.equal(mode.key, 'demo-key')
  assert.equal(mode.securityJsCode, 'demo-secret')
})

test('页面默认标回放，示例和构建入口都在', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8')
  const app = await readFile(new URL('../src/app.js', import.meta.url), 'utf8')
  assert.match(html, /回放，未连高德/)
  assert.match(app, /REPLAY_LABEL/)
  assert.match(app, /setTimeout\(run, 600\)/)
  assert.match(app, /webkitSpeechRecognition/)
  assert.match(app, /lang = 'zh-CN'/)
  assert.doesNotMatch(html, /securityJsCode\s*:\s*'[^']/)
  assert.doesNotMatch(app, /securityJsCode\s*:\s*'[^']/)
})
