import test from 'node:test'
import assert from 'node:assert/strict'
import {
  byteLen, escapedBytes, jsonBytes,
  SOFT_LIMIT, FRAME_LIMIT, INSTR_QUANTUM,
  connectionFields, featureFlags, buildSessionConnect, buildFederateStatus,
  chunkByLines, truncateInstructions, contentRef, cutRef, fitInstructions,
  assessPayload, frameBytes, frameLimitFor, fitFrame,
  serializeAttachment, stripInlineData, buildUserMessage,
} from '../lib/official.mjs'

test('connectionFields: only present keys, official names', () => {
  assert.deepEqual(connectionFields({}), {})
  assert.deepEqual(
    connectionFields({ surfaceType: 'QUICK_WORK_DESKTOP_WINDOWS', outpostId: 'd1', appVersion: '1.2.4759' }),
    { surfaceType: 'QUICK_WORK_DESKTOP_WINDOWS', outpostId: 'd1', appVersion: '1.2.4759' },
  )
})

test('featureFlags: full set vs minimal set, numeric 1', () => {
  const full = featureFlags({ full: true })
  assert.equal(full.external_agent_sign_in, 1)
  assert.equal(full.acp_first_text, 1)
  assert.equal(full.recents_promotion, 1)
  const min = featureFlags({ full: false })
  assert.equal(min.external_agent_sign_in, 1)
  assert.equal(min.acp_first_text, undefined)
  assert.equal(featureFlags({ full: true, clientRender: true }).client_render, 1)
})

test('buildSessionConnect: actor_id + ff + pf, federate_status carries user', () => {
  const p = buildSessionConnect({ actorId: 'arn:aws:actor/x', surfaceType: 'QUICK_WORK_DESKTOP_WINDOWS', outpostId: 'dev', appVersion: '1.2.4759' })
  assert.equal(p.actor_id, 'arn:aws:actor/x')
  assert.equal(p.surfaceType, 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(p.outpostId, 'dev')
  assert.equal(p.appVersion, '1.2.4759')
  assert.equal(p.external_agent_sign_in, 1)
  assert.deepEqual(buildFederateStatus(), { user: undefined })
  assert.deepEqual(buildFederateStatus({ id: 1 }), { user: { id: 1 } })
})

test('chunkByLines: no-op under budget, line-aware over budget, never splits a surrogate pair', () => {
  const short = 'a\nb\nc'
  assert.equal(chunkByLines(short, 1000), short)
  const text = 'line-one\nline-two\nline-three\n'
  const cut = chunkByLines(text, 12)
  assert.ok(escapedBytes(cut) <= 12)
  assert.ok(cut.startsWith('line-one'))
  // emoji not split
  const emoji = '😀'.repeat(100)
  const c2 = chunkByLines(emoji, 20)
  assert.ok(Array.from(c2).every((ch) => ch === '😀'))
})

test('truncateInstructions: drops nested tail then truncates file contents', () => {
  const instructions = {
    files: [{ name: 'CLAUDE.md', content: 'x'.repeat(20000) }],
    nested: [{ a: 1 }, { a: 2 }, { a: 3 }],
  }
  const trimmed = truncateInstructions(instructions, 8192)
  assert.ok(jsonBytes(trimmed) <= 8192)
  assert.equal(trimmed.files[0].truncated, true)
  assert.ok(trimmed.files[0].content.length > 0)
})

test('contentRef / cutRef are stable sha256 hex', () => {
  assert.match(contentRef({ a: 1 }), /^[0-9a-f]{64}$/)
  assert.equal(contentRef({ a: 1 }), contentRef({ a: 1 }))
  assert.notEqual(contentRef({ a: 1 }), cutRef(contentRef({ a: 1 }), 8192))
})

test('fitInstructions: whole when fits; refs + truncation when not', () => {
  const small = { files: [{ name: 'x', content: 'hi' }], nested: [] }
  const fit = fitInstructions(small, 8192)
  assert.equal(fit.truncated, false)
  assert.equal(fit.instructions, small)
  assert.equal(fit.instructions_ref, contentRef(small))
  const big = { files: [{ name: 'x', content: 'y'.repeat(30000) }], nested: [] }
  const fit2 = fitInstructions(big, 8192)
  assert.equal(fit2.truncated, true)
  assert.ok(jsonBytes(fit2.instructions) <= 8192)
})

test('assessPayload: 48 KB soft threshold', () => {
  assert.equal(assessPayload({ text: 'hi' }).tooLarge, false)
  assert.equal(assessPayload({ text: 'x'.repeat(SOFT_LIMIT) }).tooLarge, true)
})

test('frameLimitFor: 50 KB only for local project context or annotations', () => {
  assert.equal(frameLimitFor({ text: 'hi' }), null)
  assert.equal(frameLimitFor({ text: 'hi', project_context: { home: 'local' } }), FRAME_LIMIT)
  assert.equal(frameLimitFor({ text: 'hi', annotations: [{ kind: 'browser_tab' }] }), FRAME_LIMIT)
  assert.equal(frameLimitFor({ text: 'hi', project_context: { home: 'cloud' } }), null)
})

test('fitFrame: unlimited passthrough; trims instructions to fit; null when impossible', () => {
  const small = { text: 'q', project_context: { instructions: { files: [{ name: 'c', content: 'hi' }], nested: [] } } }
  const r0 = fitFrame('user_message', small, null)
  assert.equal(r0.frame, JSON.stringify({ type: 'user_message', payload: small }))

  // force a limit that requires trimming instructions
  const bigInstr = { files: [{ name: 'c', content: 'z'.repeat(40000) }], nested: [] }
  const payload = { text: 'q'.repeat(1000), project_context: { instructions: bigInstr } }
  const r1 = fitFrame('user_message', payload, 9000)
  assert.ok(r1.frame && byteLen(r1.frame) <= 9000)
  assert.equal(r1.truncatedInstructions, true)

  // text alone over the limit → null
  const tooBig = { text: 'q'.repeat(9000) }
  const r2 = fitFrame('user_message', tooBig, 8000)
  assert.equal(r2.frame, null)
})

test('serializeAttachment / stripInlineData: inline only when not out-of-band', () => {
  const inline = serializeAttachment({ type: 'image', name: 'a.png', size: 3, mimeType: 'image/png', data: 'AAA' })
  assert.equal(inline.data, 'AAA')
  const uploaded = serializeAttachment({ type: 'file', name: 'p.txt', size: 10, mimeType: 'text/plain', path: '/w/p.txt', attachmentId: 'id1' })
  assert.equal(uploaded.data, undefined)
  assert.equal(uploaded.path, '/w/p.txt')

  const stripped = stripInlineData([
    { type: 'image', name: 'a', data: 'AAA' },
    { type: 'file', name: 'p', data: 'ZZZ', path: '/w/p' },
    { type: 'file', name: 'q', attachmentId: 'id' },
  ])
  assert.equal(stripped[0].data, 'AAA') // still inline (no ref)
  assert.equal(stripped[1].data, undefined) // ref present → bytes dropped
  assert.equal(stripped[2].data, undefined)
})

test('buildUserMessage: official field names + defaults', () => {
  const p = buildUserMessage({
    text: 'hello', threadId: 't1', messageId: 'm1', mode: 'smart', effort: 'high',
    customPrompt: 'be terse', chatAgentId: null,
    connection: { surfaceType: 'QUICK_WORK_DESKTOP_WINDOWS', appVersion: '1.2.4759' },
  })
  assert.equal(p.text, 'hello')
  assert.equal(p.thread_id, 't1')
  assert.equal(p.message_id, 'm1')
  assert.equal(p.agent_mode, 'smart')
  assert.equal(p.thinking_effort, 'high')
  assert.equal(p.send_origin, 'programmatic')
  assert.equal(p.had_physical_input, false)
  assert.equal(p.auto_routing, false)
  assert.equal(p.custom_prompt, 'be terse')
  assert.equal(p.chat_agent_id, null)
  assert.deepEqual(p.pre_approved_tools, [])
  assert.deepEqual(p.preload_skills, [])
  assert.equal(p.surfaceType, 'QUICK_WORK_DESKTOP_WINDOWS')
  assert.equal(p.external_agent_sign_in, 1)
  // attachments/project_context only when present
  assert.equal(p.attachments, undefined)
  assert.equal(p.project_context, undefined)
  // no system_prompt field, matching the official client
  assert.equal(p.system_prompt, undefined)
})
