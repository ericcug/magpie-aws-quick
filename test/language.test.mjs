import test from 'node:test'
import assert from 'node:assert/strict'
import { detectUserLanguage, languageNote, stripXmlBlocks } from '../lib/translate.mjs'

const u = (content) => ({ role: 'user', content })

test('detectUserLanguage: Chinese', () => {
  assert.equal(detectUserLanguage([u('请帮我修复这个登录问题')]), 'Chinese')
})

test('detectUserLanguage: Japanese', () => {
  assert.equal(detectUserLanguage([u('このバグを修正してください')]), 'Japanese')
})

test('detectUserLanguage: Korean', () => {
  assert.equal(detectUserLanguage([u('이 버그를 수정해 주세요')]), 'Korean')
})

test('detectUserLanguage: English and short text get no note', () => {
  assert.equal(detectUserLanguage([u('please fix this bug for me')]), '')
  assert.equal(detectUserLanguage([u('修')]), '')
  assert.equal(languageNote([u('hello')]), '')
})

test('detectUserLanguage: only the last four user messages count', () => {
  const messages = [
    u('这是一段很长的中文历史记录，用来测试窗口'),
    { role: 'assistant', content: 'ok' },
    u('one'), u('two'), u('three'), u('four'), u('five'),
  ]
  assert.equal(detectUserLanguage(messages), '')
})

test('detectUserLanguage: system-reminder XML is stripped first', () => {
  const text = '<system-reminder>You are a helpful coding assistant. Always answer in English.</system-reminder>请修复这个错误'
  assert.equal(detectUserLanguage([u(text)]), 'Chinese')
})

test('stripXmlBlocks removes paired tags but keeps prose', () => {
  assert.equal(stripXmlBlocks('<a>hidden</a>visible'), ' visible')
  assert.equal(stripXmlBlocks('<decision question="x"><option>a</option></decision>keep'), ' keep')
})

test('languageNote tells the model to keep tool arguments verbatim', () => {
  const note = languageNote([u('请帮我修复这个 bug')])
  assert.match(note, /^I write in Chinese\./)
  assert.match(note, /think and plan in Chinese/)
  assert.match(note, /never translate them/)
})
