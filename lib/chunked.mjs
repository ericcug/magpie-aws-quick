// Reassembly of Quick's S2C `_chunked_frame` events.
//
// Large downlink events (long text deltas, big tool results, control frames)
// can arrive split into numbered parts:
//
//   {type:'_chunked_frame', chunk_id, chunk_index, total_chunks, data}
//
// `data` is a slice of the final JSON document. Parts may arrive out of order,
// a duplicate index may be re-sent, and two different groups can interleave.
// We buffer per chunk_id and emit the parsed object once every index is
// present. Everything else passes through untouched.
//
// Bounds matter: the socket is a shared, long-lived connection, so a broken
// upstream must not be able to grow this buffer without limit. Limits mirror
// the desktop adapter (16 MiB total, 512 parts, 16 in-flight groups, 60s TTL).

export const MAX_CHUNKED_FRAME_TOTAL_BYTES = 16 * 1024 * 1024
export const MAX_CHUNKED_FRAME_PARTS = 512
export const MAX_INFLIGHT_CHUNK_GROUPS = 16
export const CHUNK_GROUP_TTL_MS = 60_000

export class ChunkedFrameAssembler {
  constructor({ now = () => Date.now(), ttlMs = CHUNK_GROUP_TTL_MS } = {}) {
    this.now = now
    this.ttlMs = ttlMs
    this.groups = new Map() // chunk_id → {totalChunks, parts:Map, totalBytes, createdAt, transport}
  }

  /**
   * Feed one decoded event.
   * @returns {object|null} the complete event (or the passthrough event), or
   *   null when this part is still waiting / was dropped as invalid.
   */
  push(ev) {
    if (!ev || typeof ev !== 'object' || ev.type !== '_chunked_frame') return ev ?? null

    const chunkId = typeof ev.chunk_id === 'string' ? ev.chunk_id : ''
    const chunkIndex = ev.chunk_index
    const totalChunks = ev.total_chunks
    const data = typeof ev.data === 'string' ? ev.data : ''
    if (
      !chunkId ||
      !Number.isInteger(chunkIndex) ||
      !Number.isInteger(totalChunks) ||
      totalChunks <= 0 ||
      totalChunks > MAX_CHUNKED_FRAME_PARTS ||
      chunkIndex < 0 ||
      chunkIndex >= totalChunks
    ) {
      return null
    }

    this._evictExpired()

    let group = this.groups.get(chunkId)
    // A group that changes size is a different frame reusing the id — start over.
    if (group && group.totalChunks !== totalChunks) {
      this.groups.delete(chunkId)
      group = undefined
    }
    if (!group) {
      if (this.groups.size >= MAX_INFLIGHT_CHUNK_GROUPS) {
        // Drop the oldest group rather than grow without bound.
        const oldest = this.groups.keys().next().value
        if (oldest !== undefined) this.groups.delete(oldest)
      }
      group = {
        totalChunks,
        parts: new Map(),
        totalBytes: 0,
        createdAt: this.now(),
        transport: ev._transport,
      }
      this.groups.set(chunkId, group)
    }

    if (!group.parts.has(chunkIndex)) {
      const partBytes = Buffer.byteLength(data, 'utf8')
      if (group.totalBytes + partBytes > MAX_CHUNKED_FRAME_TOTAL_BYTES) {
        this.groups.delete(chunkId)
        return null
      }
      group.parts.set(chunkIndex, data)
      group.totalBytes += partBytes
    }
    if (ev._transport !== undefined) group.transport = ev._transport

    if (group.parts.size < group.totalChunks) return null

    const ordered = []
    for (let i = 0; i < group.totalChunks; i++) {
      const part = group.parts.get(i)
      if (part === undefined) {
        this.groups.delete(chunkId)
        return null
      }
      ordered.push(part)
    }
    const transport = group.transport
    this.groups.delete(chunkId)

    let parsed
    try {
      parsed = JSON.parse(ordered.join(''))
    } catch {
      return null // malformed payload — drop it safely
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    if (parsed._transport === undefined && transport !== undefined) parsed._transport = transport
    return parsed
  }

  clear() {
    this.groups.clear()
  }

  get size() {
    return this.groups.size
  }

  _evictExpired() {
    const cutoff = this.now() - this.ttlMs
    for (const [id, group] of this.groups) {
      if (group.createdAt <= cutoff) this.groups.delete(id)
    }
  }
}
