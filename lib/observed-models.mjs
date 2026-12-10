// Remember the real upstream model Quick routed each agent_mode to, and mirror
// it into magpie's model display names.
//
// Quick reports `resolved_model_id` per turn (turn_usage). There is no fixed
// "list real models" API, so this is a last-observed cache. Magpie keeps the
// name a model goes by in `<config>/magpie/settings.json` → `modelNames` and
// reads it live, so writing that key updates the picker without a restart.
//
// The name is global per provider/model, not per account: with several
// accounts the label follows the most recent observation.
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from 'node:fs'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const FILE = 'observed-models.json'
const SETTINGS = 'settings.json'

const MODE_LABEL = {
  fast: 'Quick Fast',
  balanced: 'Quick Balanced',
  smart: 'Quick Smart',
  advanced: 'Quick Advanced',
  opus55: 'Quick Opus 5.5',
}

/** `us.anthropic.claude-opus-5-5` → `Opus 5.5`. */
export function prettyModelId(modelId) {
  let s = String(modelId || '').trim()
  s = s.replace(/^(?:us|eu|apac|global)\.anthropic\./i, '').replace(/^claude[-_.]?/i, '')
  const words = s.split(/[-_.\s]+/).filter(Boolean)
  if (!words.length) return ''
  // join a trailing version pair: opus 5 5 → Opus 5.5
  if (words.length >= 2 && /^\d+$/.test(words[words.length - 1]) && /^\d+$/.test(words[words.length - 2])) {
    const last = words.pop()
    words[words.length - 1] = `${words[words.length - 1]}.${last}`
  }
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(' ')
}

/** Display name for the model picker: `Quick Smart · Opus 5.5`. */
export function observedDisplayName(mode, modelId) {
  const base = MODE_LABEL[mode] || `Quick ${mode}`
  const pretty = prettyModelId(modelId)
  return pretty ? `${base} · ${pretty}` : base
}

/**
 * Observed-model cache, persisted under the plugin's own store dir.
 * Shape: { observed: { [account]: { [mode]: {model, at} } }, applied: { [provider/model]: name } }
 */
export function createObservedModelStore({ dir, now = () => Date.now() } = {}) {
  const file = dir ? path.join(dir, FILE) : null
  let db = { observed: {}, applied: {} }
  if (file) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      if (raw && typeof raw === 'object') db = { observed: raw.observed || {}, applied: raw.applied || {} }
      // Migrate older keys that stored the raw account identity (email/ARN).
      const migrated = {}
      for (const [key, value] of Object.entries(db.observed)) {
        const id = key.includes('|') ? createHash('sha256').update(key).digest('hex').slice(0, 24) : key
        migrated[id] = value
      }
      db.observed = migrated
    } catch { /* missing/corrupt → start empty */ }
  }
  let timer = null
  const persist = () => {
    if (!file) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        mkdirSync(dir, { recursive: true })
        const tmp = `${file}.tmp`
        writeFileSync(tmp, JSON.stringify(db))
        try { chmodSync(tmp, 0o600) } catch {}
        renameSync(tmp, file)
      } catch { /* best effort */ }
    }, 200)
    timer.unref?.()
  }

  return {
    file,
    /** @returns {boolean} true when this changed the cached value. */
    record(account, mode, model) {
      const m = String(model || '').trim()
      if (!account || !mode || !m) return false
      // Hash the account identity: it can carry the email/ARN, and only the
      // per-account grouping matters here.
      const accountId = createHash('sha256').update(String(account)).digest('hex').slice(0, 24)
      db.observed[accountId] ??= {}
      const prev = db.observed[accountId][mode]
      if (prev?.model === m) return false
      db.observed[accountId][mode] = { model: m, at: now() }
      persist()
      return true
    },
    /** Newest observation for one mode across accounts. */
    latest(mode) {
      let best
      for (const byMode of Object.values(db.observed)) {
        const rec = byMode?.[mode]
        if (!rec || typeof rec.model !== 'string' || !rec.model) continue
        if (!best || (rec.at || 0) > (best.at || 0)) best = rec
      }
      return best?.model || ''
    },
    /** { mode → newest model } across all accounts. */
    latestAll() {
      const out = new Map()
      for (const byMode of Object.values(db.observed)) {
        for (const [mode, rec] of Object.entries(byMode || {})) {
          if (!rec || typeof rec.model !== 'string' || !rec.model) continue
          const prev = out.get(mode)
          if (!prev || (rec.at || 0) > (prev.at || 0)) out.set(mode, { model: rec.model, at: rec.at || 0 })
        }
      }
      return new Map([...out].map(([mode, v]) => [mode, v.model]))
    },
    applied() { return { ...db.applied } },
    setApplied(key, name) {
      if (!key) return
      if (name) db.applied[key] = name
      else delete db.applied[key]
      persist()
    },
  }
}

/** Magpie's config dir; the installed plugin lives at <config>/plugins/node_modules/<pkg>. */
export function magpieConfigDir() {
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR
  try {
    const here = path.dirname(fileURLToPath(import.meta.url))
    const pkg = path.resolve(here, '..')
    const nm = path.resolve(pkg, '..')
    const plugins = path.resolve(nm, '..')
    const config = path.resolve(plugins, '..')
    if (path.basename(plugins) === 'plugins' && path.basename(nm) === 'node_modules') return config
  } catch { /* not a file URL */ }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'magpie')
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'magpie')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'magpie')
}

/**
 * Merge display names into magpie's `modelNames`, preserving everything else.
 * Never overwrites a name the user set with `magpie model name` (anything that
 * differs from the name we last applied).
 *
 * @returns {{changed: string[], skipped: string[], missing: boolean}}
 */
export function applyModelNames(updates, { settingsFile, owned = {}, onApplied } = {}) {
  const changed = []
  const skipped = []
  const file = settingsFile || path.join(magpieConfigDir(), SETTINGS)
  let settings
  try {
    settings = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return { changed, skipped, missing: true }
  }
  if (!settings || typeof settings !== 'object') return { changed, skipped, missing: true }
  settings.modelNames ??= {}
  for (const [key, name] of Object.entries(updates || {})) {
    if (!key || !name) continue
    const current = settings.modelNames[key]
    if (!current && owned[key]) {
      skipped.push(key) // the user reset it with `magpie model name --reset`
      continue
    }
    if (current && current !== name && current !== owned[key]) {
      skipped.push(key) // user-owned name
      continue
    }
    if (current === name) continue
    settings.modelNames[key] = name
    changed.push(key)
  }
  if (!changed.length) return { changed, skipped, missing: false }
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(settings))
    try { chmodSync(tmp, 0o600) } catch {}
    renameSync(tmp, file)
    for (const key of changed) onApplied?.(key, settings.modelNames[key])
  } catch {
    return { changed: [], skipped, missing: true }
  }
  return { changed, skipped, missing: false }
}
