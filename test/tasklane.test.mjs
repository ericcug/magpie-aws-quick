import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureAnchor, forgetAnchor, buildTaskThreadId, TASK_LANE_ANCHOR_DEFAULT_NAME, TASK_LANE_ANCHOR_PROMPT } from '../lib/qbs.mjs'
import { modeFor, modelsFor, MODELS } from '../lib/translate.mjs'
import { startFakeQuick } from './helpers/fake-quick.mjs'
import { handleChatCompletions } from '../lib/handler.mjs'
import { createSessionStore } from '../lib/sessions.mjs'

const session = { id_token: 'tok', tenant_url: 'https://qbs.test', ws_host: 'qbs.test', actor_arn: 'arn:test' }

function fakeFetch(handlers) {
  const calls = []
  const fn = async (url, init = {}) => {
    const envelope = JSON.parse(init.body)
    const frame = envelope.eventBody.invokeAgent.body
    calls.push({ url, frame })
    const frames = handlers(frame) ?? []
    return new Response(JSON.stringify({
      eventResponse: { invokeAgentResponse: { status: 200, body: JSON.stringify({ frames }) } },
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  fn.calls = calls
  return fn
}

const agent = (over = {}) => ({
  id: 'agent-1', name: TASK_LANE_ANCHOR_DEFAULT_NAME, type: 'scheduled',
  visible: true, enabled: true, use_memory: false,
  prompt_override: TASK_LANE_ANCHOR_PROMPT,
  tool_policy: { rules: [], default: 'deny' }, skill_mode: 'none', ...over,
})

test('task lane model is opt-in and maps to smart', () => {
  assert.equal(modeFor('opus55'), 'smart')
  assert.equal(modeFor('aws-quick/opus55'), 'smart')
  assert.deepEqual(modelsFor({}).map((m) => m.id), MODELS.map((m) => m.id))
  assert.ok(modelsFor({ taskLane: true }).some((m) => m.id === 'opus55'))
})

test('buildTaskThreadId uses the scheduled-<agent>--<suffix> shape', () => {
  const id = buildTaskThreadId('agent-9')
  assert.match(id, /^scheduled-agent-9--[0-9a-f]{16}$/)
  assert.equal(buildTaskThreadId('a', 'deadbeef'), 'scheduled-a--deadbeef')
})

test('ensureAnchor creates a scheduled anchor when none exists', async () => {
  forgetAnchor()
  const f = fakeFetch((frame) => {
    if (frame.type === 'get_agent_configs') return [{ type: 'agent_configs', payload: { agents: [] } }]
    if (frame.type === 'create_agent') {
      assert.equal(frame.payload.type, 'scheduled')
      assert.equal(frame.payload.visible, true)
      assert.equal(frame.payload.use_memory, false)
      assert.equal(frame.payload.tool_policy.default, 'deny')
      return [{ type: 'agent_config_updated', payload: { success: true, agent: { id: 'agent-new' } } }]
    }
    return []
  })
  const res = await ensureAnchor(session, { cacheKey: 'k-create', fetchImpl: f })
  assert.deepEqual(res, { agentId: 'agent-new', name: TASK_LANE_ANCHOR_DEFAULT_NAME, created: true, repaired: false })
  assert.equal(f.calls.filter((c) => c.frame.type === 'create_agent').length, 1)
})

test('ensureAnchor reuses an already-usable anchor without writing', async () => {
  forgetAnchor()
  const f = fakeFetch((frame) => {
    if (frame.type === 'get_agent_configs') return [{ type: 'agent_configs', payload: { agents: [agent()] } }]
    return []
  })
  const res = await ensureAnchor(session, { cacheKey: 'k-reuse', fetchImpl: f })
  assert.deepEqual(res, { agentId: 'agent-1', name: TASK_LANE_ANCHOR_DEFAULT_NAME, created: false, repaired: false })
  assert.equal(f.calls.length, 1)
})

test('ensureAnchor repairs a hidden/unsafe anchor', async () => {
  forgetAnchor()
  const f = fakeFetch((frame) => {
    if (frame.type === 'get_agent_configs') {
      return [{ type: 'agent_configs', payload: { agents: [agent({ visible: false, use_memory: true })] } }]
    }
    if (frame.type === 'update_agent_config') {
      assert.equal(frame.payload.agent_id, 'agent-1')
      assert.equal(frame.payload.updates.visible, true)
      assert.equal(frame.payload.updates.use_memory, false)
      return [{ type: 'agent_config_updated', payload: { success: true } }]
    }
    return []
  })
  const res = await ensureAnchor(session, { cacheKey: 'k-repair', fetchImpl: f })
  assert.deepEqual(res, { agentId: 'agent-1', name: TASK_LANE_ANCHOR_DEFAULT_NAME, created: false, repaired: true })
})

test('ensureAnchor caches per account and retries after failure', async () => {
  forgetAnchor()
  let fail = true
  const f = fakeFetch((frame) => {
    if (frame.type === 'get_agent_configs') {
      if (fail) throw new Error('boom')
      return [{ type: 'agent_configs', payload: { agents: [agent()] } }]
    }
    return []
  })
  await assert.rejects(ensureAnchor(session, { cacheKey: 'k-cache', fetchImpl: f }), /boom/)
  fail = false
  const res = await ensureAnchor(session, { cacheKey: 'k-cache', fetchImpl: f })
  assert.equal(res.agentId, 'agent-1')
})

// ---- handler integration -------------------------------------------------

function qbsAnchorFetch(agentId = 'agent-1') {
  return fakeFetch((frame) => {
    if (frame.type === 'get_agent_configs') return [{ type: 'agent_configs', payload: { agents: [] } }]
    if (frame.type === 'create_agent') return [{ type: 'agent_config_updated', payload: { success: true, agent: { id: agentId } } }]
    return []
  })
}

function directOutpost(fake) {
  return {
    direct: true,
    outpostId: async () => 'dev-1',
    session: async () => ({
      ws_host: fake.wsHost,
      id_token: 'test-token',
      tenant_url: 'https://qbs.test',
      actor_arn: 'arn:test',
      usable_until: Math.floor(Date.now() / 1000) + 600,
    }),
  }
}

test('handler routes opus55 through a scheduled task-lane thread', async () => {
  forgetAnchor()
  const fake = await startFakeQuick({})
  try {
    const qbs = qbsAnchorFetch('agent-1')
    const res = await handleChatCompletions({
      body: { model: 'opus55', messages: [{ role: 'user', content: 'hi' }] },
      outpostMgr: { ensure: async () => directOutpost(fake) },
      sessions: createSessionStore(),
      options: { taskLane: true, identity: 'acct-task', fetchImpl: qbs, log: () => {} },
    })
    assert.equal(res.status, 200)
    const sent = fake.state.userMessages.at(-1)
    assert.match(sent.threadId, /^scheduled-agent-1--[0-9a-f]{16}$/)
    assert.equal(sent.payload.agent_mode, 'smart')
    assert.equal(sent.payload.incognito, false)
    assert.equal(qbs.calls.filter((c) => c.frame.type === 'create_agent').length, 1)
  } finally {
    await fake.close()
  }
})

test('task-lane threads are reused on the next turn', async () => {
  forgetAnchor()
  const fake = await startFakeQuick({})
  try {
    const qbs = qbsAnchorFetch('agent-2')
    const sessions = createSessionStore()
    const outpostMgr = { ensure: async () => directOutpost(fake) }
    const options = { taskLane: true, identity: 'acct-reuse', fetchImpl: qbs, log: () => {} }
    const first = await handleChatCompletions({
      body: { model: 'opus55', messages: [{ role: 'user', content: 'hi' }] },
      outpostMgr, sessions, options,
    })
    const reply = (await first.json()).choices[0].message
    const firstThread = fake.state.userMessages.at(-1).threadId

    const second = await handleChatCompletions({
      body: {
        model: 'opus55',
        messages: [{ role: 'user', content: 'hi' }, reply, { role: 'user', content: 'again' }],
      },
      outpostMgr, sessions, options,
    })
    assert.equal(second.status, 200)
    assert.equal(fake.state.userMessages.at(-1).threadId, firstThread)
    // only the new tail is sent on a reused thread
    assert.equal(fake.state.userMessages.at(-1).payload.text.trim(), 'again')
  } finally {
    await fake.close()
  }
})

test('opus55 falls back to a normal thread when taskLane is disabled', async () => {
  forgetAnchor()
  const fake = await startFakeQuick({})
  try {
    const res = await handleChatCompletions({
      body: { model: 'opus55', messages: [{ role: 'user', content: 'hi' }] },
      outpostMgr: { ensure: async () => directOutpost(fake) },
      sessions: createSessionStore(),
      options: { identity: 'acct-off', fetchImpl: qbsAnchorFetch(), log: () => {} },
    })
    assert.equal(res.status, 200)
    assert.doesNotMatch(fake.state.userMessages.at(-1).threadId, /^scheduled-/)
    assert.equal(fake.state.userMessages.at(-1).payload.incognito, true)
  } finally {
    await fake.close()
  }
})

test('opus55 falls back when the session is not OAuth (no qbs route)', async () => {
  forgetAnchor()
  const fake = await startFakeQuick({})
  try {
    const outpost = { ...directOutpost(fake), direct: false }
    const res = await handleChatCompletions({
      body: { model: 'opus55', messages: [{ role: 'user', content: 'hi' }] },
      outpostMgr: { ensure: async () => outpost },
      sessions: createSessionStore(),
      options: { taskLane: true, identity: 'acct-local', fetchImpl: qbsAnchorFetch(), log: () => {} },
    })
    assert.equal(res.status, 200)
    assert.doesNotMatch(fake.state.userMessages.at(-1).threadId, /^scheduled-/)
  } finally {
    await fake.close()
  }
})
