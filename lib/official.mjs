// Faithful port of the Amazon Quick desktop client's OUTBOUND frame construction,
// reverse-engineered from the unpacked app (v1.2.4759,
// `dist/renderer/assets/startup-*.js`). This module is the "conversion layer"
// vocabulary: the pieces the official client uses to turn a user turn into a
// `user_message` (or `session_connect`) frame and to keep it under the server's
// byte budget.
//
// Everything here mirrors a specific minified function/constant in the bundle:
//   ff()   -> connectionFields()        connection identity fields
//   pf()   -> featureFlags()            feature flag bitfield
//   S7t()  -> buildUserMessage()        user_message payload (relay-relevant subset)
//   os()   -> serializeAttachment()     attachment entry
//   oYe()  -> stripInlineData()         drop inline bytes once out-of-band
//   _S/vS  -> byteLen()/escapedBytes()/jsonBytes()
//   S2e()  -> chunkByLines()            line-aware truncation
//   w2e()  -> truncateInstructions()    truncate project_context.instructions
//   k2e/A2e-> contentRef()/cutRef()     content hashes for instruction refs
//   F2e()  -> fitInstructions()         fit instructions into a byte budget
//   SS()   -> assessPayload()           48 KB soft "tooLarge"
//   CS()   -> fitFrame()                build/trim a frame to a hard limit
//   t7t()  -> frameLimitFor()           when the 50 KB client cap applies
//
// Nothing here does I/O; it is pure and unit-testable.

import { createHash } from 'node:crypto'

const te = new TextEncoder()
const td = new TextDecoder()

/** UTF-8 byte length of a string. */
export const byteLen = (s) => te.encode(String(s ?? '')).length

/** Bytes of a JSON document. */
export const jsonBytes = (obj) => byteLen(JSON.stringify(obj))

/** Bytes a JS string adds inside a JSON document (quotes excluded) — the app's `vS`. */
export const escapedBytes = (s) => Math.max(0, byteLen(JSON.stringify(String(s ?? ''))) - 2)

// ---- constants (exact values from the bundle) ------------------------------
export const SURFACE = 'QUICK_WORK_DESKTOP_WINDOWS'
/** 48_000 — `R2e`, the soft "tooLarge" threshold (`SS`). */
export const SOFT_LIMIT = 48_000
/** 50_000 — `xS`, the hard client frame limit applied by `CS` via `t7t`. */
export const FRAME_LIMIT = 50_000
/** 128 — `B2e`, slack the app reserves when trimming instructions inside a frame.
 *  We use a slightly larger slack (the sha256 hex refs we attach are longer than
 *  the app's), but keep it a fixed reserve so the loop stays single-pass. */
export const FRAME_SLACK = 512
/** 8192 — `bS`, the instruction truncation quantum. */
export const INSTR_QUANTUM = 8192
/** 63 * 1024 — the upstream `user_message` reassembled-JSON cap (`FrameTooLarge`). */
export const UPSTREAM_FRAME_LIMIT = 63 * 1024

/** Official user-facing copy when a plain message is too large (`wS()`). */
export const OVERSIZE_MESSAGE =
  'Message too long to send. Try shortening it or attaching it as a file instead.'
/** Official copy when a frame is too large with its attached context (`tL()`). */
export const FRAME_TOO_LARGE_MESSAGE =
  'Message not sent. It is too large with its attached context. Shorten it or remove some context, then try again.'

// ---- ff() / pf() -----------------------------------------------------------

/**
 * Connection identity fields (`ff`). Only present keys are emitted, matching the
 * app (surfaceType/outpostId/appVersion/clientInstanceId).
 */
export function connectionFields({ surfaceType, outpostId, appVersion, clientInstanceId } = {}) {
  const n = {}
  if (clientInstanceId) n.clientInstanceId = clientInstanceId
  if (surfaceType) n.surfaceType = surfaceType
  if (outpostId) n.outpostId = outpostId
  if (appVersion) n.appVersion = appVersion
  return n
}

/**
 * Feature flag bitfield (`pf`). `full` mirrors the app's AIDP/dev build (the
 * richer set); `full:false` mirrors the minimal set. Numeric 1 = on.
 */
export function featureFlags({ full = true, selfRegisteringConnectors = false, clientRender = false } = {}) {
  const t = full
    ? { acp_first_text: 1, user_notification: 1, subtask_progress: 1, external_agent_sign_in: 1, recents_promotion: 1 }
    : { external_agent_sign_in: 1, recents_promotion: 1 }
  if (full && selfRegisteringConnectors) t.self_registering_connectors = 1
  if (clientRender) t.client_render = 1
  return t
}

/** `{ type:'session_connect', payload: buildSessionConnect(...) }` payload (`ff()+pf()` + actor_id). */
export function buildSessionConnect({ actorId, full = true, selfRegisteringConnectors, clientRender, ...conn } = {}) {
  return {
    actor_id: actorId ?? '',
    ...connectionFields(conn),
    ...featureFlags({ full, selfRegisteringConnectors, clientRender }),
  }
}

/** `{ type:'federate_status', payload: { user } }` payload — sent right after session_connect. */
export function buildFederateStatus(user) {
  return { user: user ?? undefined }
}

// ---- project_context.instructions (S2e / w2e / k2e / A2e / F2e) ------------

/**
 * Truncate `text` to <= `maxBytes` escaped bytes, cutting on line boundaries
 * when possible (the app's `S2e`). Falls back to a char-wise cut for one very
 * long line. Never splits a surrogate pair (iterates by code point).
 */
export function chunkByLines(text, maxBytes) {
  const str = String(text ?? '')
  if (maxBytes <= 0) return ''
  if (escapedBytes(str) <= maxBytes) return str
  const lines = str.split(/(?<=\n)/)
  let used = 0
  let take = 0
  for (const ln of lines) {
    const b = escapedBytes(ln)
    if (used + b > maxBytes) break
    used += b
    take += ln.length
  }
  if (take > 0) return str.slice(0, take)
  // a single over-long first line: cut by code point
  let acc = ''
  let u = 0
  for (const ch of Array.from(lines[0] ?? '')) {
    const b = escapedBytes(ch)
    if (u + b > maxBytes) break
    u += b
    acc += ch
  }
  return acc
}

/**
 * Truncate a `project_context.instructions` object to `maxBytes` (the app's
 * `w2e`). Shape: `{ files:[{name, content, truncated, ...}], nested:[...],
 * nested_truncated }`. Nested entries are dropped from the tail first, then
 * each file's `content` is line-truncated into the remaining budget.
 */
export function truncateInstructions(instructions, maxBytes = INSTR_QUANTUM) {
  if (!instructions || jsonBytes(instructions) <= maxBytes) return instructions
  const srcFiles = Array.isArray(instructions.files) ? instructions.files : []
  let files = srcFiles.map((f) => ({ ...f, content: '', truncated: false }))
  let nested = Array.isArray(instructions.nested) ? [...instructions.nested] : []
  let nestedTruncated = instructions.nested_truncated
  const size = () => jsonBytes({ ...instructions, files, nested, nested_truncated: nestedTruncated })
  while (nested.length > 0 && size() > maxBytes) {
    nested = nested.slice(0, -1)
    nestedTruncated = true
  }
  let room = Math.max(0, maxBytes - size())
  files = srcFiles.map((f) => {
    const full = String(f.content ?? '')
    const kept = chunkByLines(full, Math.max(0, room))
    room -= escapedBytes(kept)
    return kept.length === full.length ? { ...f } : { ...f, content: kept, truncated: true }
  })
  return { ...instructions, files, nested, nested_truncated: nestedTruncated }
}

/** sha256 of the JSON form (the app's `k2e`) — the `instructions_ref`. */
export function contentRef(obj) {
  return createHash('sha256').update(JSON.stringify(obj)).digest('hex')
}

/** sha256 of `cut:<ref>:<n>` (the app's `A2e`) — a ref for a truncation point. */
export function cutRef(ref, n) {
  return createHash('sha256').update(`cut:${ref}:${n}`).digest('hex')
}

/**
 * Fit `instructions` into `budget` bytes (the app's `F2e`): keep whole when it
 * fits, otherwise truncate to a multiple of `quantum` and attach content-hash
 * refs so the server can dedupe/cache repeated instruction payloads.
 */
export function fitInstructions(instructions, budget, { quantum = INSTR_QUANTUM, prevRef = null } = {}) {
  if (!instructions) return null
  // Port of F2e: use the quantum-aligned budget when it is non-zero (or a prior
  // ref exists); otherwise fall back to the raw budget so a sub-quantum frame
  // can still carry a (small) instructions slice.
  const q = Math.floor(budget / quantum) * quantum
  const aligned = q > 0 || prevRef !== null ? q : Math.floor(budget)
  if (aligned <= 0) return null
  const trimmed = truncateInstructions(instructions, aligned)
  const ref = contentRef(instructions)
  const baseRef = contentRef(trimmed)
  const truncated = jsonBytes(trimmed) !== jsonBytes(instructions)
  return { instructions: trimmed, instructions_ref: ref, instructions_base_ref: baseRef, truncated }
}

// ---- frame budget (SS / CS / t7t) ------------------------------------------

/**
 * Soft assessment of a payload (the app's `SS`/`z2e`): escaped-JSON byte size
 * of the payload object, flagged `tooLarge` above the 48 KB soft limit.
 */
export function assessPayload(payload) {
  const bytes = Math.max(0, jsonBytes(payload) - 2)
  return { bytes, tooLarge: bytes > SOFT_LIMIT }
}

/** Full frame byte size for `{type, payload}` (the app's `_S(JSON.stringify(...))`). */
export function frameBytes(type, payload) {
  return jsonBytes({ type, payload })
}

/**
 * The hard client-side frame limit (the app's `t7t`): 50 KB only when this is a
 * cloud session carrying a local project context or annotations; otherwise null
 * (the server's own 64 KB cap governs).
 */
export function frameLimitFor(payload, { cloudMode = true } = {}) {
  const pc = payload?.project_context
  const hasAnnotations = Array.isArray(payload?.annotations) && payload.annotations.length > 0
  return cloudMode && ((pc && pc.home === 'local') || hasAnnotations) ? FRAME_LIMIT : null
}

/**
 * Build `{frame, payload, bytes}` for `{type, payload}` under a byte `limit`
 * (the app's `CS`). Over the limit it first strips `project_context.instructions`
 * entirely; if that still does not fit it returns `frame:null`. Otherwise it
 * re-adds the instructions trimmed to the remaining budget (`fitInstructions`).
 */
export function fitFrame(type, payload, limit, { prevRef = null, quantum = INSTR_QUANTUM } = {}) {
  const frame = JSON.stringify({ type, payload })
  if (limit == null) return { frame, payload, bytes: byteLen(frame) }
  let bytes = byteLen(frame)
  if (bytes <= limit) return { frame, payload, bytes }
  const pc = payload?.project_context
  if (!pc || typeof pc !== 'object' || !('instructions' in pc)) return { frame: null, payload, bytes }
  const { instructions, ...pcRest } = pc
  const stripped = { ...payload, project_context: pcRest }
  const strippedFrame = JSON.stringify({ type, payload: stripped })
  const strippedBytes = byteLen(strippedFrame)
  if (strippedBytes > limit) return { frame: null, payload: stripped, bytes: strippedBytes }
  const fit = fitInstructions(instructions, limit - strippedBytes - FRAME_SLACK, { prevRef, quantum })
  if (fit) {
    const withInstr = { ...payload, project_context: { ...pcRest, ...fit } }
    const f2 = JSON.stringify({ type, payload: withInstr })
    const b2 = byteLen(f2)
    if (b2 <= limit) return { frame: f2, payload: withInstr, bytes: b2, truncatedInstructions: fit.truncated }
  }
  return { frame: strippedFrame, payload: stripped, bytes: strippedBytes }
}

// ---- attachments (os / oYe) ------------------------------------------------

/**
 * Serialize one attachment entry the way the app does (`os`): always the
 * metadata; `data` only when it is NOT bound out-of-band (i.e. no path/id yet).
 */
export function serializeAttachment(a) {
  const out = {
    type: a?.type,
    name: a?.name,
    size: a?.size,
    mimeType: a?.mimeType,
    path: a?.path,
    attachmentId: a?.attachmentId,
    contentSha256: a?.contentSha256,
  }
  if (!a?.boundOutOfBand) out.data = a?.data
  if (a?.isAnnotationSource) out.isAnnotationSource = true
  return out
}

/**
 * Drop inline `data` from any attachment that already carries a `path` or
 * `attachmentId` (the app's `oYe`) — the last line of defence against putting
 * file bytes into the frame.
 */
export function stripInlineData(attachments) {
  if (!Array.isArray(attachments)) return attachments
  return attachments.map((a) => {
    if (!a || typeof a !== 'object' || !('data' in a)) return a
    if (!a.path && !a.attachmentId) return a
    const { data, ...rest } = a
    return rest
  })
}

// ---- user_message (S7t, relay-relevant subset) -----------------------------

/**
 * Build a `user_message` payload using the official field names/defaults.
 * This is the relay-relevant subset of `S7t`: it omits purely desktop-only
 * fields (acp_*, a2a_agent_id, voice, panel_edits, mcp_app_context, …) and of
 * course the caller's OpenAI-only fields. Extra official fields can be passed
 * through `extra`.
 *
 * @param {object} o
 * @param {string} o.text              rendered transcript text
 * @param {string} o.threadId
 * @param {string} o.messageId
 * @param {string} o.mode              agent_mode (fast|balanced|smart|advanced)
 * @param {string} [o.effort]          thinking_effort
 * @param {string} [o.timezone]
 * @param {string} [o.locale]
 * @param {string|null} [o.customPrompt]
 * @param {string|null} [o.chatAgentId]
 * @param {Array}  [o.attachments]
 * @param {object} [o.projectContext]
 * @param {string} [o.sendOrigin]
 * @param {boolean}[o.hadPhysicalInput]
 * @param {boolean}[o.autoRouting]
 * @param {boolean}[o.webSearchEnabled]
 * @param {Array}  [o.preApprovedTools]
 * @param {Array}  [o.preloadSkills]
 * @param {string} [o.traceId]
 * @param {object} [o.connection]      {surfaceType,outpostId,appVersion,clientInstanceId}
 * @param {boolean}[o.full]            full pf() flag set (default true)
 * @param {object} [o.extra]           extra official fields to merge last
 */
export function buildUserMessage({
  text,
  threadId,
  messageId,
  mode,
  effort,
  timezone = 'UTC',
  locale = 'en-US',
  customPrompt = null,
  chatAgentId = null,
  attachments,
  projectContext,
  sendOrigin = 'programmatic',
  hadPhysicalInput = false,
  autoRouting = false,
  webSearchEnabled = false,
  preApprovedTools = [],
  preloadSkills = [],
  traceId,
  connection = {},
  full = true,
  extra = {},
} = {}) {
  const p = {
    ...(traceId ? { traceId } : {}),
    text,
    send_origin: sendOrigin,
    had_physical_input: hadPhysicalInput,
    ...connectionFields(connection),
    ...featureFlags({ full }),
    message_id: messageId,
    thread_id: threadId,
  }
  if (Array.isArray(attachments) && attachments.length) p.attachments = attachments
  Object.assign(p, {
    agent_mode: mode,
    ...(effort ? { thinking_effort: effort } : {}),
    user_timezone: timezone,
    user_locale: locale,
    custom_prompt: customPrompt,
    chat_agent_id: chatAgentId,
    auto_routing: autoRouting,
    web_search_enabled: webSearchEnabled,
    pre_approved_tools: preApprovedTools,
    preload_skills: preloadSkills,
    ...(projectContext ? { project_context: projectContext } : {}),
    ...extra,
  })
  return p
}
