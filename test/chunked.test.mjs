import test from 'node:test'
import assert from 'node:assert/strict'
import { ChunkedFrameAssembler, MAX_CHUNKED_FRAME_PARTS, MAX_INFLIGHT_CHUNK_GROUPS } from '../lib/chunked.mjs'

const frame = (id, index, total, data, extra = {}) => ({
  type: '_chunked_frame', chunk_id: id, chunk_index: index, total_chunks: total, data, ...extra,
})
const parts = (id, strings) => strings.map((s, i) => frame(id, i, strings.length, s))

test('chunked: passes non-chunked events through untouched', () => {
  const a = new ChunkedFrameAssembler()
  const ev = { type: 'text_delta', thread_id: 't1', payload: { delta: 'hi' } }
  assert.equal(a.push(ev), ev)
  assert.equal(a.push(null), null)
})

test('chunked: assembles in-order parts into one parsed event', () => {
  const a = new ChunkedFrameAssembler()
  const p = parts('c1', ['{"type":"text_delta",', '"thread_id":"t1",', '"payload":{"delta":"hello"}}'])
  assert.equal(a.push(p[0]), null)
  assert.equal(a.push(p[1]), null)
  const ev = a.push(p[2])
  assert.deepEqual(ev, { type: 'text_delta', thread_id: 't1', payload: { delta: 'hello' } })
  assert.equal(a.size, 0)
})

test('chunked: assembles out-of-order parts', () => {
  const a = new ChunkedFrameAssembler()
  const p = parts('c1', ['{"type":"x",', '"a":1,', '"b":2}'])
  assert.equal(a.push(p[2]), null)
  assert.equal(a.push(p[0]), null)
  assert.deepEqual(a.push(p[1]), { type: 'x', a: 1, b: 2 })
})

test('chunked: ignores duplicate indexes without double-counting bytes', () => {
  const a = new ChunkedFrameAssembler()
  const p = parts('c1', ['{"type":"x",', '"a":1}'])
  assert.equal(a.push(p[0]), null)
  assert.equal(a.push(p[0]), null) // duplicate
  assert.deepEqual(a.push(p[1]), { type: 'x', a: 1 })
})

test('chunked: interleaved groups assemble independently', () => {
  const a = new ChunkedFrameAssembler()
  const x = parts('cx', ['{"type":"x",', '"v":1}'])
  const y = parts('cy', ['{"type":"y",', '"v":2}'])
  assert.equal(a.push(x[0]), null)
  assert.equal(a.push(y[0]), null)
  assert.deepEqual(a.push(x[1]), { type: 'x', v: 1 })
  assert.deepEqual(a.push(y[1]), { type: 'y', v: 2 })
})

test('chunked: a changed total_chunks resets the group instead of mixing frames', () => {
  const a = new ChunkedFrameAssembler()
  assert.equal(a.push(frame('c1', 0, 2, '{"type":"x",')), null)
  // same id, different total → drop the stale group; the new one starts fresh
  assert.equal(a.push(frame('c1', 0, 3, '{"type":"y",')), null)
  assert.equal(a.push(frame('c1', 1, 3, '"v":2,')), null)
  assert.deepEqual(a.push(frame('c1', 2, 3, '"z":3}')), { type: 'y', v: 2, z: 3 })
})

test('chunked: rejects invalid indexes and oversized part counts', () => {
  const a = new ChunkedFrameAssembler()
  assert.equal(a.push(frame('', 0, 1, '{}')), null)
  assert.equal(a.push(frame('c', -1, 2, '{}')), null)
  assert.equal(a.push(frame('c', 2, 2, '{}')), null)
  assert.equal(a.push(frame('c', 0, 0, '{}')), null)
  assert.equal(a.push(frame('c', 0, MAX_CHUNKED_FRAME_PARTS + 1, '{}')), null)
  assert.equal(a.size, 0)
})

test('chunked: caps in-flight groups, dropping the oldest', () => {
  const a = new ChunkedFrameAssembler()
  for (let i = 0; i < MAX_INFLIGHT_CHUNK_GROUPS + 2; i++) {
    a.push(frame(`g${i}`, 0, 2, '{"type":"x",'))
  }
  assert.equal(a.size, MAX_INFLIGHT_CHUNK_GROUPS)
  // the oldest two were evicted; the newest still completes
  assert.deepEqual(a.push(frame(`g${MAX_INFLIGHT_CHUNK_GROUPS + 1}`, 1, 2, '"v":1}')), { type: 'x', v: 1 })
})

test('chunked: expires stale incomplete groups', () => {
  let t = 1_000
  const a = new ChunkedFrameAssembler({ now: () => t, ttlMs: 100 })
  a.push(frame('c1', 0, 2, '{"type":"x",'))
  t += 101
  a.push(frame('c2', 0, 2, '{"type":"y",'))
  assert.equal(a.size, 1) // c1 evicted
  assert.deepEqual(a.push(frame('c2', 1, 2, '"v":1}')), { type: 'y', v: 1 })
})

test('chunked: malformed assembled JSON is dropped safely', () => {
  const a = new ChunkedFrameAssembler()
  assert.equal(a.push(frame('c1', 0, 2, '{"type":')), null)
  assert.equal(a.push(frame('c1', 1, 2, 'oops}')), null)
  assert.equal(a.size, 0)
})

test('chunked: drops a group whose total exceeds the byte budget', () => {
  const a = new ChunkedFrameAssembler()
  const big = 'x'.repeat(16 * 1024 * 1024 + 1)
  assert.equal(a.push(frame('c1', 0, 2, big)), null)
  assert.equal(a.size, 0)
})

test('chunked: preserves _transport from the fragments', () => {
  const a = new ChunkedFrameAssembler()
  const p = parts('c1', ['{"type":"x",', '"v":1}'])
  p[0]._transport = 'worker-a'
  a.push(p[0])
  assert.deepEqual(a.push(p[1]), { type: 'x', v: 1, _transport: 'worker-a' })
})

test('chunked: clear() drops all buffered groups', () => {
  const a = new ChunkedFrameAssembler()
  a.push(frame('c1', 0, 2, '{"type":"x",'))
  a.clear()
  assert.equal(a.size, 0)
})
