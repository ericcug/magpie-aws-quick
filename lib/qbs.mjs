// OAuth `qbs-event` bridge + scheduled-anchor management for the Opus 5.5
// task lane.
//
// Quick routes a chat turn by thread scope:
//   thread_id = "<uuid>"                      → user-conversation lane
//   thread_id = "scheduled-<agentId>--<sfx>"  → task_stream lane
// Trial accounts currently route `smart` on the task_stream lane to
// us.anthropic.claude-opus-5-5 while the normal lane falls back to Sonnet.
//
// The lane needs one visible scheduled agent per account as the thread anchor.
// All anchor CRUD goes over the same `qbs-event` HTTP bridge the attachment
// uploader uses (no extra WebSocket).
import crypto from 'node:crypto'

export const TASK_LANE_MODEL_ID = 'opus55'
export const TASK_LANE_ANCHOR_PREFIX = 'scheduled-'
export const TASK_LANE_ANCHOR_DEFAULT_NAME = 'magpie-opus-anchor'
export const TASK_LANE_ANCHOR_PROMPT =
  'You are a helpful, precise assistant. Follow the user\'s requested output format concisely and accurately, including structured tool calls when requested by the caller. If triggered on a schedule with no user request, reply with OK.'

const ANCHOR_INTERVAL_MINUTES = 1380 // 23h — minimizes background triggers
const APP_VERSION = '1.2.4660'
const SURFACE = process.platform === 'win32' ? 'QUICK_WORK_DESKTOP_WINDOWS' : 'QUICK_WORK_DESKTOP_MAC'

function fail(reason, message, status) {
  const e = new Error(message)
  e.reason = reason
  if (status) e.status = status
  return e
}

const isAbort = (e, signal) => signal?.aborted || e?.name === 'AbortError'

/** {tenant}/integration/quick-work/ — from tenant_url, else ws_host. */
function qbsBase(session) {
  const tenant = String(session?.tenant_url ?? '').trim().replace(/\/+$/, '')
  if (tenant) return `${tenant}/integration/quick-work/`
  const ws = String(session?.ws_host ?? '').trim().replace(/\/+$/, '')
  if (!ws) return ''
  const http = /^wss:\/\//i.test(ws) ? `https://${ws.slice(6)}`
    : /^ws:\/\//i.test(ws) ? `http://${ws.slice(5)}`
      : `https://${ws}`
  return `${http}/integration/quick-work/`
}

/** Unwrap api_response / {body} envelopes down to the parsed response body. */
function unwrapInvokeResponse(envelope) {
  let inv = envelope?.eventResponse?.invokeAgentResponse
  if (typeof inv === 'string') {
    try { inv = inv.trim() ? JSON.parse(inv) : undefined } catch { inv = undefined }
  }
  let api = inv?.api_response ?? inv
  if (typeof api === 'string') {
    try { api = api.trim() ? JSON.parse(api) : undefined } catch { api = undefined }
  }
  return api
}

/**
 * POST one `invokeAgent` qbs-event and return its parsed body.
 * @param {object} p
 * @param {object} p.session  OAuth sncs-shaped session ({id_token, tenant_url|ws_host})
 * @param {string} p.path     e.g. "api/ws-rpc" or "store/sessions/<id>"
 * @param {'GET'|'POST'|'DELETE'} [p.method]
 * @param {object} [p.body]
 */
export async function qbsInvoke({
  session, path, method = 'POST', body, outpostId,
  fetchImpl = globalThis.fetch, signal,
}) {
  const token = session?.id_token
  if (!token) throw fail('auth', 'session has no id_token')
  const base = qbsBase(session)
  if (!base) throw fail('auth', 'session has no tenant_url or ws_host')

  const evt = {
    eventType: 'invokeAgent',
    eventBody: { invokeAgent: {
      path,
      queryParams: { surfaceType: SURFACE, appVersion: APP_VERSION, _method: method },
      body: body ?? {},
      workingSessionId: crypto.randomUUID(),
      outpostId: outpostId || crypto.randomUUID(),
    } },
  }

  let r
  try {
    r = await fetchImpl(`${base}qbs-event`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'x-amzn-qs-internal-trace-id': crypto.randomUUID(),
      },
      body: JSON.stringify(evt),
      signal,
    })
  } catch (e) {
    if (isAbort(e, signal)) throw e
    throw fail('transport', `qbs-event ${path} failed: ${e?.message ?? e}`)
  }
  if (r.status === 401 || r.status === 403) throw fail('auth', `qbs-event ${path} rejected: HTTP ${r.status}`, r.status)
  if (!r.ok) throw fail('http', `qbs-event ${path} failed: HTTP ${r.status}`, r.status)

  let envelope
  try { envelope = await r.json() } catch { throw fail('protocol', `qbs-event ${path} returned malformed JSON`) }
  const envErr = envelope?.errorMessage || envelope?.error
  if (envErr) throw fail('upstream', `qbs-event ${path} error: ${String(envErr).slice(0, 220)}`)

  const api = unwrapInvokeResponse(envelope)
  const innerStatus = Number(api?.status ?? api?.statusCode)
  if (Number.isFinite(innerStatus) && innerStatus >= 400) {
    throw fail('upstream', `qbs-event ${path} failed (inner ${innerStatus})`, innerStatus)
  }
  let out = api?.body
  if (typeof out === 'string') {
    if (!out.trim()) return {}
    try { out = JSON.parse(out) } catch { return {} }
  }
  return out ?? {}
}

/** `api/ws-rpc` returns {frames:[…]}; tolerate one extra body wrapper. */
export function extractFrames(data) {
  let cur = data
  for (let i = 0; i < 4; i++) {
    if (typeof cur === 'string') {
      try { cur = JSON.parse(cur) } catch { return [] }
      continue
    }
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return []
    if (Array.isArray(cur.frames)) return cur.frames
    if ('body' in cur) { cur = cur.body; continue }
    return []
  }
  return []
}

async function rpc(session, frame, opts) {
  const data = await qbsInvoke({ session, path: 'api/ws-rpc', method: 'POST', body: frame, ...opts })
  return extractFrames(data)
}

function asRecord(v) { return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined }
const readBool = (v) => v === true || v === 'true'

/** All scheduled agents on the account (one page is enough for our anchor). */
export async function listScheduledAgents(session, opts = {}) {
  const frames = await rpc(session, { type: 'get_agent_configs', payload: {} }, opts)
  const out = []
  for (const frame of frames) {
    if (frame?.type === 'error') {
      const p = asRecord(frame.payload)
      throw fail('upstream', `get_agent_configs failed: ${String(p?.message || p?.error || 'error frame').slice(0, 200)}`)
    }
    if (frame?.type !== 'agent_configs') continue
    const agents = asRecord(frame.payload)?.agents
    if (!Array.isArray(agents)) continue
    for (const item of agents) {
      const rec = asRecord(item)
      if (!rec || typeof rec.id !== 'string' || !rec.id.trim()) continue
      const policy = asRecord(rec.tool_policy)
      out.push({
        id: rec.id.trim(),
        name: typeof rec.name === 'string' ? rec.name : undefined,
        type: typeof rec.type === 'string' ? rec.type : undefined,
        visible: readBool(rec.visible),
        enabled: readBool(rec.enabled),
        useMemory: rec.use_memory === false ? false : rec.use_memory === true ? true : undefined,
        promptOverride: typeof rec.prompt_override === 'string' ? rec.prompt_override : undefined,
        toolPolicyDefault: typeof policy?.default === 'string' ? policy.default : undefined,
        skillMode: typeof rec.skill_mode === 'string' ? rec.skill_mode : undefined,
      })
    }
  }
  return out
}

async function createAnchorAgent(session, name, prompt, opts) {
  const frames = await rpc(session, {
    type: 'create_agent',
    payload: {
      type: 'scheduled',
      name,
      enabled: true,
      model: 'smart',
      thinking_effort: 'off',
      prompt_override: prompt,
      use_memory: false,
      schedule: { type: 'interval', minutes: ANCHOR_INTERVAL_MINUTES, timezone: 'UTC', locale: 'en-US' },
      tool_policy: { rules: [], default: 'deny' },
      skill_mode: 'none',
      visible: true,
      ephemeral: false,
      pre_resolved_skills: [],
      triggers: [],
    },
  }, opts)
  for (const frame of frames) {
    if (frame?.type !== 'agent_config_updated') continue
    const p = asRecord(frame.payload)
    if (p?.success === false) continue
    const id = asRecord(p?.agent)?.id
    if (typeof id === 'string' && id.trim()) return id.trim()
  }
  return ''
}

async function updateAnchorAgent(session, agentId, updates, opts) {
  const frames = await rpc(session, { type: 'update_agent_config', payload: { agent_id: agentId, updates } }, opts)
  for (const frame of frames) {
    if (frame?.type !== 'agent_config_updated') continue
    if (asRecord(frame.payload)?.success === true) return true
  }
  return false
}

const anchorCache = new Map() // cacheKey → Promise<{agentId, name, created, repaired}>

/** Drop a cached anchor (e.g. after the account changes or an auth failure). */
export function forgetAnchor(cacheKey) {
  if (cacheKey) anchorCache.delete(cacheKey)
  else anchorCache.clear()
}

/**
 * Ensure one usable scheduled anchor for this account.
 * Cached per `cacheKey`; failures are evicted so the next request retries.
 */
export async function ensureAnchor(session, { cacheKey, name, prompt, fetchImpl, signal, log } = {}) {
  const key = cacheKey || `${session?.ws_host || ''}|${session?.actor_arn || ''}`
  const cached = anchorCache.get(key)
  if (cached) return cached

  const wanted = String(name || TASK_LANE_ANCHOR_DEFAULT_NAME).trim()
  const targetPrompt = String(prompt || TASK_LANE_ANCHOR_PROMPT).trim()

  const pending = (async () => {
    const agents = await listScheduledAgents(session, { fetchImpl, signal })
    const scheduled = agents.filter((a) => a.type === 'scheduled')
    const chosen = scheduled.find((a) => (a.name || '').trim() === wanted)
    if (chosen) {
      const ok = chosen.visible === true
        && chosen.enabled === true
        && chosen.useMemory === false
        && (chosen.toolPolicyDefault === undefined || chosen.toolPolicyDefault === 'deny')
        && (chosen.skillMode === undefined || chosen.skillMode === 'none')
        && (chosen.promptOverride || '').trim() === targetPrompt
      if (ok) return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: false }

      const repaired = await updateAnchorAgent(session, chosen.id, {
        visible: true,
        enabled: true,
        use_memory: false,
        tool_policy: { rules: [], default: 'deny' },
        skill_mode: 'none',
        prompt_override: targetPrompt,
      }, { fetchImpl, signal })
      if (repaired) return { agentId: chosen.id, name: chosen.name || wanted, created: false, repaired: true }
      throw fail('anchor', `scheduled anchor ${chosen.id} exists but could not be made usable`)
    }

    const id = await createAnchorAgent(session, wanted, targetPrompt, { fetchImpl, signal })
    if (!id) throw fail('anchor', 'create_agent returned no agent id for the scheduled anchor')
    log?.(`[task-lane] created scheduled anchor ${id} (${wanted})`)
    return { agentId: id, name: wanted, created: true, repaired: false }
  })()

  anchorCache.set(key, pending)
  try {
    return await pending
  } catch (e) {
    if (anchorCache.get(key) === pending) anchorCache.delete(key)
    throw e
  }
}

const randomSuffix = () => crypto.randomBytes(8).toString('hex')

/** `scheduled-<agentId>--<16 hex>` — the task_stream scope Quick routes to Opus. */
export function buildTaskThreadId(agentId, suffix = randomSuffix()) {
  return `${TASK_LANE_ANCHOR_PREFIX}${agentId}--${suffix}`
}

export function isTaskThreadId(threadId) {
  return typeof threadId === 'string' && threadId.startsWith(TASK_LANE_ANCHOR_PREFIX) && threadId.includes('--')
}

const SAFE_SESSION_ID = /^[A-Za-z0-9._:-]{1,256}$/

/** Best-effort soft delete of one retired task-lane thread. */
export async function softDeleteThread(session, threadId, opts = {}) {
  const id = String(threadId || '').trim()
  if (!SAFE_SESSION_ID.test(id)) return { deleted: false }
  try {
    const out = await qbsInvoke({ session, path: `store/sessions/${encodeURIComponent(id)}`, method: 'DELETE', ...opts })
    return { deleted: true, ...(typeof out?.deleted_at === 'number' ? { deletedAt: out.deleted_at } : {}) }
  } catch (e) {
    if (/\b404\b/.test(String(e?.message ?? ''))) return { deleted: true }
    throw e
  }
}

/**
 * Permanently empty the account's cloud trash. Account-wide: this also erases
 * sessions the user deleted in the official app, so callers must opt in.
 */
export async function purgeDeletedSessions(session, maxAgeDays = 0, opts = {}) {
  return qbsInvoke({ session, path: 'store/sessions/purge', method: 'POST', body: { max_age_days: maxAgeDays }, ...opts })
}
