import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  prettyModelId, observedDisplayName, createObservedModelStore, applyModelNames,
} from '../lib/observed-models.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

test('prettyModelId strips the vendor prefix and joins version pairs', () => {
  assert.equal(prettyModelId('us.anthropic.claude-opus-5-5'), 'Opus 5.5')
  assert.equal(prettyModelId('us.anthropic.claude-sonnet-5'), 'Sonnet 5')
  assert.equal(prettyModelId('global.anthropic.claude-haiku-5-5'), 'Haiku 5.5')
  assert.equal(prettyModelId(''), '')
})

test('observedDisplayName keeps the agent mode label', () => {
  assert.equal(observedDisplayName('smart', 'us.anthropic.claude-opus-5-5'), 'Quick Smart · Opus 5.5')
  assert.equal(observedDisplayName('opus55', 'us.anthropic.claude-opus-5-5'), 'Quick Opus 5.5 · Opus 5.5')
  assert.equal(observedDisplayName('fast', ''), 'Quick Fast')
})

test('observed-model store keeps the newest value per mode', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aq-obs-'))
  try {
    let t = 1
    const store = createObservedModelStore({ dir, now: () => t++ })
    assert.equal(store.record('acct-a', 'smart', 'model-a'), true)
    assert.equal(store.record('acct-a', 'smart', 'model-a'), false) // unchanged
    t = 10
    assert.equal(store.record('acct-b', 'smart', 'model-b'), true)
    assert.equal(store.latest('smart'), 'model-b')
    assert.deepEqual([...store.latestAll()], [['smart', 'model-b']])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('applyModelNames writes only missing/owned names and preserves the rest', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aq-settings-'))
  const file = path.join(dir, 'settings.json')
  try {
    writeFileSync(file, JSON.stringify({
      theme: 'dark',
      modelNames: { 'other/model': 'Keep Me', 'aws-quick/fast': 'User Fast' },
    }))
    const res = applyModelNames({
      'aws-quick/smart': 'Quick Smart · Opus 5.5',
      'aws-quick/fast': 'Quick Fast · Haiku 5.5',
    }, { settingsFile: file, owned: {} })
    assert.deepEqual(res.changed, ['aws-quick/smart'])
    assert.deepEqual(res.skipped, ['aws-quick/fast']) // user-owned
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(saved.theme, 'dark')
    assert.equal(saved.modelNames['other/model'], 'Keep Me')
    assert.equal(saved.modelNames['aws-quick/fast'], 'User Fast')
    assert.equal(saved.modelNames['aws-quick/smart'], 'Quick Smart · Opus 5.5')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('applyModelNames updates its own previous name but respects a reset', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aq-settings-'))
  const file = path.join(dir, 'settings.json')
  try {
    writeFileSync(file, JSON.stringify({ modelNames: { 'aws-quick/smart': 'Quick Smart · Sonnet 5' } }))
    const owned = { 'aws-quick/smart': 'Quick Smart · Sonnet 5' }
    const res = applyModelNames({ 'aws-quick/smart': 'Quick Smart · Opus 5.5' }, { settingsFile: file, owned })
    assert.deepEqual(res.changed, ['aws-quick/smart'])

    // user reset the name: do not put it back
    writeFileSync(file, JSON.stringify({ modelNames: {} }))
    const reset = applyModelNames({ 'aws-quick/smart': 'Quick Smart · Opus 5.5' }, {
      settingsFile: file, owned: { 'aws-quick/smart': 'Quick Smart · Opus 5.5' },
    })
    assert.deepEqual(reset.changed, [])
    assert.deepEqual(reset.skipped, ['aws-quick/smart'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('handler reports the resolved model to onObservedModel', async () => {
  const fake = await startFakeQuick({})
  try {
    const calls = []
    const outpost = {
      direct: true,
      outpostId: async () => 'dev',
      session: async () => ({
        ws_host: fake.wsHost, id_token: 't', tenant_url: 'https://qbs.test',
        actor_arn: 'arn:test', usable_until: Math.floor(Date.now() / 1000) + 600,
      }),
    }
    const res = await handleChatCompletions({
      body: { model: 'smart', messages: [{ role: 'user', content: 'hi' }] },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      options: {
        identity: 'acct-x', log: () => {},
        onObservedModel: (account, mode, model) => calls.push({ account, mode, model }),
      },
    })
    assert.equal(res.status, 200)
    assert.deepEqual(calls.at(-1), { account: 'acct-x', mode: 'smart', model: 'fake-resolved' })
  } finally {
    await fake.close()
  }
})
